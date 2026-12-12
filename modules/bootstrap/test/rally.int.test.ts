import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { joinRally, startSpawnRally, type ContentPack } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";

import { createApp, loadContentPack } from "../src/app.js";

const waitSeconds = 300;
let timestamp = Date.parse("2026-01-01T00:00:00Z");
const clock = { now: () => new Date(timestamp) };
const advance = (seconds: number) => {
    timestamp += seconds * 1000;
};
let container: StartedPostgreSqlContainer | undefined;
let app: FastifyInstance;
let pack: ContentPack;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const directory = await mkdtemp(join(tmpdir(), "4x-rallies-"));
    try {
        await cp(fileURLToPath(new URL("../../../content/fixture", import.meta.url)), directory, {
            recursive: true,
        });
        const colonyPath = join(directory, "colony.json");
        const settings = JSON.parse(await readFile(colonyPath, "utf8"));
        await writeFile(
            colonyPath,
            JSON.stringify({
                ...settings,
                rallyWaitSeconds: [waitSeconds],
                grants: { marches: 1, rallySize: 6 },
            })
        );
        const encountersPath = join(directory, "encounters.json");
        const encounters = JSON.parse(await readFile(encountersPath, "utf8"));
        Object.assign(encounters[0].levels[1], {
            rallyOnly: true,
            rallyReward: { resources: { alpha: 7 }, items: { "crate-alpha": 2 } },
        });
        await writeFile(encountersPath, JSON.stringify(encounters));
        pack = loadContentPack(directory);
        const databaseUrl = container.getConnectionUri();
        app = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            clock,
            maintenanceToken: "maintenance",
        });
        database = connect(databaseUrl);
        transactions = new PgUnitOfWork(database.db);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

afterAll(async () => {
    await database?.close();
    await app?.close();
    await container?.stop();
});

async function player() {
    const account = (
        await app.inject({ method: "POST", url: "/accounts", payload: { name: "tester" } })
    ).json();
    const headers = { authorization: `Bearer ${account.token}` };
    const colony = (await app.inject({ method: "POST", url: "/colonies", headers })).json<{
        id: string;
    }>();
    await transactions.run(async ({ colonies }) => {
        const stored = (await colonies.findByIdForUpdate(colony.id))!;
        await colonies.update({ ...stored, units: { "unit-a": 10 } });
    });
    return { id: colony.id, headers, url: `/colonies/${colony.id}` };
}

type Player = Awaited<ReturnType<typeof player>>;

async function allies(leader: Player, joiner: Player) {
    const created = await app.inject({
        method: "POST",
        url: `${leader.url}/alliance`,
        headers: leader.headers,
        payload: { name: "rally allies" },
    });
    expect(created.statusCode).toBe(201);
    const allianceId: string = created.json().id;
    await app.inject({
        method: "POST",
        url: `${joiner.url}/alliance/request`,
        headers: joiner.headers,
        payload: { allianceId },
    });
    const approved = await app.inject({
        method: "POST",
        url: `${leader.url}/alliance/approve`,
        headers: leader.headers,
        payload: { colonyId: joiner.id },
    });
    expect(approved.statusCode).toBe(200);
    return allianceId;
}

const send = (owner: Player, spawnId: string) =>
    app.inject({
        method: "POST",
        url: `${owner.url}/marches`,
        headers: owner.headers,
        payload: { spawnId, army: { "unit-a": 3 } },
    });
const reports = async (owner: Player) =>
    (
        await app.inject({ method: "GET", url: `${owner.url}/reports`, headers: owner.headers })
    ).json().reports;
const mapSpawn = async (owner: Player, spawnId: string) =>
    (await app.inject({ method: "GET", url: "/map", headers: owner.headers }))
        .json()
        .spawns.find(({ id }: { id: string }) => id === spawnId);
const prune = () =>
    app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

it("persists and prunes rallies without changing lazy spawn replay", async () => {
    const leader = await player();
    const joiner = await player();
    const allianceId = await allies(leader, joiner);
    const rallyId = randomUUID();
    const joinId = randomUUID();
    const spawnId = "spawn-1";
    const army = { "unit-a": 3 };
    const rally = await transactions.run(async ({ colonies, rallies, spawns }) => {
        const leaderColony = (await colonies.findByIdForUpdate(leader.id))!;
        const started = startSpawnRally(
            pack,
            leaderColony,
            { id: rallyId, spawnId, waitSeconds },
            army,
            allianceId,
            clock.now()
        );
        await rallies.insert(started.rally);
        await spawns.addArrival(started.arrival);
        await colonies.update(started.colony);
        return started.rally;
    });
    await transactions.run(async ({ colonies, rallies, spawns }) => {
        expect(await spawns.arrivals(rally.arrivesAt, [spawnId])).toEqual([
            { spawnId, marchId: rallyId, rallyId, arrivesAt: rally.arrivesAt },
        ]);
        const [stored] = await rallies.findByIds([rallyId]);
        const joinerColony = (await colonies.findByIdForUpdate(joiner.id))!;
        const joined = joinRally(pack, joinerColony, stored, joinId, army, allianceId, clock.now());
        await rallies.addJoin(rallyId, joined.join);
        await colonies.update(joined.colony);
    });

    timestamp = rally.arrivesAt.getTime();
    expect(await mapSpawn(joiner, spawnId)).toMatchObject({ up: false });
    const rival = await player();
    advance(600);
    expect((await send(rival, spawnId)).statusCode).toBe(201);
    advance(25 * 3600);
    expect((await prune()).statusCode).toBe(200);
    expect(await reports(joiner)).toEqual([
        expect.objectContaining({
            id: joinId,
            type: "march.fought",
            payload: expect.objectContaining({
                rallyId,
                result: expect.objectContaining({ winner: "attacker" }),
            }),
        }),
    ]);
    await transactions.run(async ({ rallies, spawns }) => {
        expect(await rallies.findByIds([rallyId])).toEqual([]);
        expect(await spawns.arrivals(clock.now(), [spawnId])).toHaveLength(1);
    });
});

const requestRally = (owner: Player, path = "", payload?: object) =>
    app.inject({
        method: path || payload ? "POST" : "GET",
        url: `${owner.url}/rallies${path}`,
        headers: owner.headers,
        payload,
    });

it("starts, shares and recalls spawn rallies through the colony API", async () => {
    const leader = await player();
    const joiner = await player();
    const rival = await player();
    const spawnId = "spawn-2";
    const army = { "unit-a": 3 };
    const payload = { spawnId, army, waitSeconds };
    expect((await requestRally(leader, "", payload)).json().error).toBe("NOT_IN_ALLIANCE");
    const allianceId = await allies(leader, joiner);
    expect((await send(leader, spawnId)).json().error).toBe("RALLY_REQUIRED");

    const started = await requestRally(leader, "", payload);
    expect(started.statusCode).toBe(201);
    const [march] = started.json().marches;
    const { rallyId, launchAt, arrivesAt } = march;
    expect(march.phase).toBe("gathering");
    expect((await requestRally(rival)).json()).toEqual({ rallies: [] });
    expect((await requestRally(rival, `/${rallyId}/join`, { army })).json().error).toBe(
        "NOT_ALLIED"
    );
    expect(await mapSpawn(leader, spawnId)).toMatchObject({ rallyOnly: true, up: true });

    await app.inject({
        method: "POST",
        url: `${rival.url}/alliance/request`,
        headers: rival.headers,
        payload: { allianceId },
    });
    expect(
        (
            await app.inject({
                method: "POST",
                url: `${leader.url}/alliance/approve`,
                headers: leader.headers,
                payload: { colonyId: rival.id },
            })
        ).statusCode
    ).toBe(200);
    advance(1);
    const candidates = [joiner, rival];
    const joins = await Promise.all(
        candidates.map((candidate) => requestRally(candidate, `/${rallyId}/join`, { army }))
    );
    expect(
        joins.map(({ statusCode }) => statusCode).toSorted((left, right) => left - right)
    ).toEqual([201, 409]);
    const accepted = joins.findIndex(({ statusCode }) => statusCode === 201);
    const first = candidates[accepted];
    const remaining = candidates[1 - accepted];
    expect(joins[1 - accepted].json().error).toBe("RALLY_FULL");

    advance(1);
    expect((await requestRally(first, `/${rallyId}/recall`)).json().marches[0]).toMatchObject({
        phase: "returning",
        result: { outcome: "recalled" },
    });
    expect((await requestRally(first, `/${rallyId}/join`, { army })).json().error).toBe(
        "ALREADY_JOINED"
    );
    const second = await requestRally(remaining, `/${rallyId}/join`, { army });
    expect(second.statusCode).toBe(201);
    const joinMarch = second.json().marches[0];
    expect((await requestRally(remaining)).json()).toEqual({
        rallies: [
            {
                rallyId,
                leaderColonyId: leader.id,
                spawnId,
                launchAt,
                arrivesAt,
                phase: "gathering",
                participantColonyIds: [leader.id, remaining.id],
            },
        ],
    });

    timestamp = Date.parse(launchAt) + 1000;
    expect((await requestRally(remaining)).json().rallies[0].phase).toBe("marching");
    expect((await requestRally(remaining, `/${rallyId}/recall`)).json().error).toBe(
        "MARCH_NOT_RECALLABLE"
    );
    expect(
        (
            await app.inject({
                method: "POST",
                url: `${remaining.url}/alliance/leave`,
                headers: remaining.headers,
            })
        ).statusCode
    ).toBe(200);
    expect((await requestRally(leader)).json().rallies[0].participantColonyIds).toEqual([
        leader.id,
        remaining.id,
    ]);

    timestamp = Math.max(Date.parse(march.returnsAt), Date.parse(joinMarch.returnsAt));
    expect((await requestRally(leader)).json()).toEqual({ rallies: [] });
    for (const participant of [leader, remaining]) {
        expect(await reports(participant)).toEqual([
            expect.objectContaining({
                type: "march.fought",
                payload: expect.objectContaining({
                    rallyId,
                    result: expect.objectContaining({ winner: "attacker" }),
                    reward: { alpha: 7, items: { "crate-alpha": 2 } },
                }),
            }),
        ]);
    }
});
