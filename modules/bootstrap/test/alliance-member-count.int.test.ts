import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildApi } from "@4x-engine/api";
import { createServices, DomainEventBus } from "@4x-engine/application";
import { addSeconds } from "@4x-engine/core";
import {
    connect,
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    type Connection,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { createPack, unbootedPack } from "./content-packs.js";
import { behindAllianceLock } from "./postgres-locks.js";
import { TEST_API, TEST_AUTH, withActionKeys } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const START = new Date("2026-01-01T00:00:00Z");
const DELETION_WAIT_SECONDS = 90 * 24 * 60 * 60;
const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));

let now = START;
let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let database: Connection | undefined;
let app: FastifyInstance;

beforeAll(async () => {
    postgres = await startPostgres();
    database = connect(await postgres.createDatabase());
    await runMigrations(database.db);
    await openFirstWorld(database.db, START);
    const directory = await createPack({
        resources: [{ id: "supply", starting: 0, defaultStorage: 100 }],
        buildings: [],
        profile: { avatars: [{ id: "basic", default: true }] },
    });
    try {
        const services = createServices({
            pack: loadContentPack(directory),
            packIdentity: unbootedPack,
            clock: { now: () => now },
            random: cryptoRandom,
            unitOfWork: new PgUnitOfWork(database.db),
            domainEvents: new DomainEventBus(() => {}),
            auth: TEST_AUTH,
        });
        app = withActionKeys(
            buildApi(services, {
                ...TEST_API,
                authRateLimits: { requestsPerMinute: 0, newAccountsPerHour: 0 },
                maintenanceToken: "maintenance",
            })
        );
    } finally {
        await rm(directory, { force: true, recursive: true });
    }
});

afterAll(async () => {
    await app?.close();
    await database?.close();
    await postgres?.stop();
});

beforeEach(() => {
    now = START;
});

async function foundPlayer() {
    const { headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);
    const { id } = founded.json<{ id: string }>();

    return {
        id,
        headers,
        /** Asks something of its alliance, and expects that to work. */
        async post(path: string, payload: object = {}) {
            const answer = await app.inject({
                method: "POST",
                url: `/bases/${id}/alliance${path}`,
                headers,
                payload,
            });
            expect(answer.statusCode, answer.body).toBeLessThan(300);
            return answer.json<{ id: string }>();
        },
    };
}

/** An alliance of one more member than `joiners`, and those members. */
async function foundAlliance(joiners: number) {
    const leader = await foundPlayer();
    const { id } = await leader.post("", { name: `Counted ${randomUUID().slice(0, 8)}` });
    const members = await Promise.all(Array.from({ length: joiners }, () => foundPlayer()));
    for (const member of members) {
        await member.post("/request", { allianceId: id });
        await leader.post("/approve", { baseId: member.id });
    }

    return { id, leader, members };
}

/** The alliance's stored count, and the one its memberships give. */
async function countsOf(allianceId: string) {
    const { rows } = await database!.db.$client.query<{ stored: number; members: number }>(
        `select member_count as stored, (
            select count(*)::int from alliance_memberships
            where alliance_id = alliances.id and left_at is null
        ) as members from alliances where id = $1`,
        [allianceId]
    );
    return rows[0];
}

const fixedId = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

const counts = (members: number) => ({ stored: members, members });

it("follows a founding, joins, a kick and a leave, and other bases joining again", async () => {
    const { id, leader, members } = await foundAlliance(0);
    expect(members).toEqual([]);
    expect(await countsOf(id)).toEqual(counts(1));

    const [kicked, leaver] = [await foundPlayer(), await foundPlayer()];
    for (const [index, player] of [kicked, leaver].entries()) {
        await player.post("/request", { allianceId: id });
        await leader.post("/approve", { baseId: player.id });
        expect(await countsOf(id)).toEqual(counts(2 + index));
    }

    now = addSeconds(now, 1);
    await leader.post("/kick", { baseId: kicked.id });
    expect(await countsOf(id)).toEqual(counts(2));

    await leaver.post("/leave");
    expect(await countsOf(id)).toEqual(counts(1));

    now = addSeconds(now, 1);
    await kicked.post("/request", { allianceId: id });
    await leader.post("/approve", { baseId: kicked.id });
    expect(await countsOf(id)).toEqual(counts(2));
});

it("follows the deletion of a member's account and of the leader's", async () => {
    const { id, leader, members } = await foundAlliance(3);
    expect(await countsOf(id)).toEqual(counts(4));

    for (const [player, left] of [
        [members[0], 3],
        [leader, 2],
    ] as const) {
        const asked = await app.inject({
            method: "POST",
            url: "/accounts/me/deletion",
            headers: player.headers,
        });
        expect(asked.statusCode).toBe(201);
        now = addSeconds(now, DELETION_WAIT_SECONDS);
        const pruned = await app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
        expect(pruned.json()).toMatchObject({ deletedAccounts: 1 });

        expect(await countsOf(id)).toEqual(counts(left));
    }
});

it("counts changes that meet at the alliance's lock", async () => {
    const { id, leader, members } = await foundAlliance(3);
    const joiners = [await foundPlayer(), await foundPlayer()];
    for (const joiner of joiners) {
        await joiner.post("/request", { allianceId: id });
    }
    now = addSeconds(now, 1);

    await behindAllianceLock(database!.db, id, () => [
        members[0].post("/leave"),
        ...joiners.map((joiner) => leader.post("/approve", { baseId: joiner.id })),
    ]);
    expect(await countsOf(id)).toEqual(counts(5));

    await behindAllianceLock(database!.db, id, () => [
        members[1].post("/leave"),
        members[2].post("/leave"),
    ]);
    expect(await countsOf(id)).toEqual(counts(3));
});

it.each([
    [
        "a leave",
        async ({ members }: Awaited<ReturnType<typeof foundAlliance>>) => members[0].post("/leave"),
        2,
    ],
    [
        "a change of leader",
        async ({ leader, members }: Awaited<ReturnType<typeof foundAlliance>>) =>
            leader.post("/leader", { baseId: members[0].id }),
        3,
    ],
])("puts a wrong count right at %s", async (_change, change, left) => {
    const alliance = await foundAlliance(2);
    await database!.db.$client.query("update alliances set member_count = 40 where id = $1", [
        alliance.id,
    ]);
    now = addSeconds(now, 1);

    await change(alliance);

    expect(await countsOf(alliance.id)).toEqual(counts(left));
});

it("is filled by the migration for the alliances there are", async () => {
    const db = connectForTest(await postgres!.createDatabase());
    const history = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    const migration = history.findIndex((name) => name.endsWith("_add_alliance_member_count.sql"));
    expect(migration).toBeGreaterThan(0);
    const apply = async (files: Array<string>) => {
        for (const file of files) {
            await db.execute(await readFile(join(migrations, file), "utf8"));
        }
    };
    await apply(history.slice(0, migration));
    await db.execute(`
        insert into worlds (id, number, name, opened_at) values ('${fixedId(1)}', 1, 'World 1', now());
        insert into accounts (id, created_at)
            select gen_random_uuid(), now() from generate_series(1, 6);
        insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
                resources_at, buildings, x, y, version)
            select id, id, '${fixedId(1)}', '${fixedId(1)}', id::text, '{}', now(), '{}',
                row_number() over (), 0, 1 from accounts;
        insert into alliances (id, world_id, name, leader_base_id, created_at) values
            ('${fixedId(1)}', '${fixedId(1)}', 'Four of five', gen_random_uuid(), now()),
            ('${fixedId(2)}', '${fixedId(1)}', 'One', gen_random_uuid(), now());
        insert into alliance_memberships (base_id, alliance_id, joined_at, left_at)
            select id, case x when 6 then '${fixedId(2)}'::uuid else '${fixedId(1)}' end, now(),
                case x when 5 then now() end from bases;
    `);

    await apply(history.slice(migration, migration + 1));

    const { rows } = await db.execute("select member_count from alliances order by id");
    expect(rows).toEqual([{ member_count: 4 }, { member_count: 1 }]);
});
