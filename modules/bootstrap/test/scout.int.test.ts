import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { addMilliseconds, addSeconds, startScout, type ContentPack } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";

import { createApp, loadContentPack } from "../src/app.js";
import { behindColonyLock, expectRowLockWaiters } from "./postgres-locks.js";

const fixture = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
let now = new Date("2026-01-01T00:00:00Z");
let container: StartedPostgreSqlContainer | undefined;
let app: FastifyInstance;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;
let pack: ContentPack;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const databaseUrl = container.getConnectionUri();
    const directory = await mkdtemp(join(tmpdir(), "4x-scouts-"));
    try {
        await cp(fixture, directory, { recursive: true });
        const colonyPath = join(directory, "colony.json");
        const settings = JSON.parse(await readFile(colonyPath, "utf8"));
        await writeFile(
            colonyPath,
            JSON.stringify({ ...settings, scoutSpeed: 3600, scoutCost: { beta: 20 } })
        );
        const rolePath = join(directory, "roles.json");
        const roles = JSON.parse(await readFile(rolePath, "utf8"));
        await writeFile(
            rolePath,
            JSON.stringify([...roles, { id: "scout", grants: { scouts: 1, scoutDetail: 3 } }])
        );
        await writeFile(
            join(directory, "quests.json"),
            JSON.stringify({
                quests: [
                    {
                        id: "visits",
                        reset: "none",
                        steps: [
                            {
                                count: { on: "colony.scouted", points: 1 },
                                target: 10,
                                reward: { resources: { beta: 1 } },
                            },
                        ],
                    },
                ],
            })
        );
        pack = loadContentPack(directory);
        app = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            clock: { now: () => now },
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
    database = connect(databaseUrl);
    transactions = new PgUnitOfWork(database.db);
}, 120_000);

afterAll(async () => {
    await database?.close();
    await app?.close();
    await container?.stop();
});

async function player(role?: string) {
    const account = await app.inject({
        method: "POST",
        url: "/accounts",
        payload: { name: "tester" },
    });
    const headers = { authorization: `Bearer ${account.json().token}` };
    const created = await app.inject({ method: "POST", url: "/colonies", headers });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    const owner = { id, headers, url: `/colonies/${id}` };
    if (role) {
        expect((await post(owner, "/role", { roleId: role })).statusCode).toBe(200);
    }
    return owner;
}

type Player = Awaited<ReturnType<typeof player>>;

const read = (owner: Player, suffix: string) =>
    app.inject({ url: `${owner.url}${suffix}`, headers: owner.headers });

const post = (owner: Player, suffix: string, payload?: object) =>
    app.inject({ method: "POST", url: `${owner.url}${suffix}`, headers: owner.headers, payload });

async function seedScout(sender: Player, target: Player) {
    return transactions.run(async ({ colonies, scouts }) => {
        await colonies.lockByIds([sender.id, target.id]);
        const sending = (await colonies.findById(sender.id))!;
        const defending = (await colonies.findById(target.id))!;
        const { colony, scout } = startScout(
            pack,
            sending,
            { id: randomUUID(), target: defending, allied: false, scouts: [] },
            now
        );
        await colonies.update(colony);
        await scouts.insert(scout);
        return scout;
    });
}

it.each(["target", "sender"])(
    "saves one immutable result when the %s settles first",
    async (first) => {
        const sender = await player("scout");
        const target = await player();
        const scout = await seedScout(sender, target);
        now = addMilliseconds(scout.arrivesAt, -1);
        expect((await read(target, "/reports")).json().reports).toEqual([]);

        now = scout.arrivesAt;
        if (first === "sender") {
            expect((await read(sender, "/reports")).statusCode).toBe(200);
        }
        const targetInbox = await read(target, "/reports");
        expect(targetInbox.json().reports).toEqual([
            {
                id: scout.id,
                type: "colony.scouted",
                at: scout.arrivesAt.toISOString(),
                read: false,
                payload: { scoutId: scout.id, senderColonyId: sender.id },
            },
        ]);
        now = addSeconds(now, 1);
        await transactions.run(async ({ colonies }) => {
            const saved = (await colonies.findByIdForUpdate(target.id))!;
            await colonies.update({ ...saved, resources: { ...saved.resources, beta: 35 } });
        });
        const senderInbox = await read(sender, "/reports");
        expect(senderInbox.json().reports).toEqual([
            expect.objectContaining({
                id: scout.id,
                type: "scout.report",
                at: scout.arrivesAt.toISOString(),
                payload: expect.objectContaining({
                    scoutId: scout.id,
                    targetColonyId: target.id,
                    resources: { alpha: expect.any(Number), beta: 200 },
                    level: 3,
                }),
            }),
        ]);
        expect((await read(sender, "/reports")).json()).toEqual(senderInbox.json());
        expect((await read(target, "/reports")).json()).toEqual(targetInbox.json());
        const savedSender = await transactions.run(({ colonies }) => colonies.findById(sender.id));
        expect(savedSender?.questProgress).toMatchObject([{ questId: "visits", points: { 0: 1 } }]);
    }
);

it("waits for a target write before capturing its arrival state", async () => {
    const sender = await player("scout");
    const target = await player();
    const scout = await seedScout(sender, target);

    const [inbox] = await behindColonyLock(
        database.db,
        target.id,
        () => [read(sender, "/reports")],
        async (colonies) => {
            const stored = (await colonies.findById(target.id))!;
            await colonies.update({ ...stored, resources: { ...stored.resources, beta: 35 } });
            now = scout.arrivesAt;
        }
    );
    expect(inbox.json().reports).toMatchObject([
        { id: scout.id, payload: { resources: { beta: 35 } } },
    ]);
});

it("retries a settlement whose lock set gained a scout while it waited", async () => {
    const sender = await player("scout");
    const target = await player();
    let inbox: ReturnType<typeof read> | undefined;
    let scoutId: string | undefined;
    try {
        await transactions.run(async ({ colonies, scouts }) => {
            await colonies.lockByIds([sender.id, target.id]);
            inbox = read(target, "/reports");
            await expectRowLockWaiters(database.db, "colonies", 1);

            const sending = (await colonies.findById(sender.id))!;
            const defending = (await colonies.findById(target.id))!;
            const { colony, scout } = startScout(
                pack,
                sending,
                { id: randomUUID(), target: defending, allied: false, scouts: [] },
                now
            );
            await scouts.insert(scout);
            await colonies.update(colony);
            scoutId = scout.id;
            now = scout.arrivesAt;
        });
    } finally {
        await inbox;
    }
    expect((await inbox)?.json().reports).toMatchObject([{ id: scoutId, type: "colony.scouted" }]);
});
