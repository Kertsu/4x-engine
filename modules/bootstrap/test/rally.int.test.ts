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
            JSON.stringify({ ...settings, rallyWaitSeconds: [waitSeconds] })
        );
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
