import { rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";

import { addMilliseconds, MS_PER_SECOND } from "@4x-engine/core";
import type { Connection, DatabaseLimits } from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { serverLogger } from "../src/log/server-logger.js";
import { createAccount, homeWorldOf } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const OPERATOR = { authorization: "Bearer admin", "x-admin-actor": "operator" };

/** Longer than a test may take, so that no other limit steps in for the one a test sets. */
const FOREVER_MS = 100 * MS_PER_SECOND;
const PATIENT: Partial<DatabaseLimits> = {
    connectionMs: FOREVER_MS,
    queryMs: FOREVER_MS,
    lockMs: FOREVER_MS,
    transactionMs: FOREVER_MS,
};

/** Of the default pool of 10: half of what the background work leaves. */
const PLACES = 4;

/** As big as a light map gets in the pack below: room for 500 bases of 2 × 2 tiles. */
const LIGHT_PART = "x=0&y=0&width=50&height=40";

const WAITS_FOR_LOCK = "wait_event_type = 'Lock'";

let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let contentPackDir: string;
let databaseUrl: string;
/** The test's own way in. Its sessions have no limits. */
let database: Connection["db"];

beforeAll(async () => {
    // The fixture, with a map that has room for more bases than a light one.
    contentPackDir = await copyFixturePack();
    const map = { width: 101, height: 100, secondsPerTile: 10, baseSize: 2, spawns: [], nodes: [] };
    await writeFile(join(contentPackDir, "map.json"), JSON.stringify(map));
    await writeFile(join(contentPackDir, "encounters.json"), "[]");
    postgres = await startPostgres();
});

afterAll(async () => {
    await postgres?.stop();
    await rm(contentPackDir, { recursive: true, force: true });
});

beforeEach(async () => {
    databaseUrl = await postgres!.createDatabase();
    database = connectForTest(databaseUrl);
});

/** A server with one player, who has a base, and an event. */
async function startServer(config: Partial<AppConfig> = {}) {
    const reasons: Array<string> = [];
    const arrived = { count: 0 };
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        adminToken: "admin",
        databaseLimits: PATIENT,
        logger: serverLogger({
            write: (line: string) => {
                const { msg, reason }: { msg: string; reason: string } = JSON.parse(line);
                if (msg === "server busy") {
                    reasons.push(reason);
                } else if (msg === "incoming request") {
                    arrived.count += 1;
                }
            },
        }),
        ...config,
    });
    onTestFinished(() => app.close());
    const { headers } = await createAccount(app);
    const { id } = (await app.inject({ method: "POST", url: "/bases", headers })).json<{
        id: string;
    }>();
    const window = {
        templateId: "gather-race",
        startsAt: addMilliseconds(new Date(), 60 * MS_PER_SECOND).toISOString(),
    };
    const scheduled = await app.inject({
        method: "POST",
        url: "/admin/event-windows",
        headers: OPERATOR,
        payload: window,
    });
    expect(scheduled.statusCode, scheduled.body).toBe(201);

    return {
        app,
        /** Why it answered `SERVER_BUSY`, as it logged that. */
        reasons,
        /** How many requests have reached it. */
        arrived,
        headers,
        baseId: id,
        worldId: await homeWorldOf(app, { headers }),
        eventId: scheduled.json<{ id: string }>().id,
        /** What the event was scheduled with. */
        window,
        get: async (url: string) => (await app.inject({ url, headers })).statusCode,
        /** Saves the base, with the start of a build: once, as its queue is full then. */
        save: async () =>
            (
                await app.inject({
                    method: "POST",
                    url: `/bases/${id}/builds`,
                    headers,
                    payload: { buildingId: "storehouse" },
                })
            ).statusCode,
    };
}

type Server = Awaited<ReturnType<typeof startServer>>;

/** Each heavy read, with the table whose lock holds it. */
const HEAVY: Array<[string, string, (server: Server) => string]> = [
    ["bases by power", "alliances", ({ baseId }) => `/bases/${baseId}/leaderboards/power`],
    [
        "alliances by power",
        "alliances",
        ({ baseId }) => `/bases/${baseId}/leaderboards/power?scope=alliance`,
    ],
    ["the browser", "alliances", ({ baseId }) => `/bases/${baseId}/alliances`],
    ["a search in the browser", "alliances", ({ baseId }) => `/bases/${baseId}/alliances?q=a`],
    ["a whole map", "alliances", ({ worldId }) => `/map?worldId=${worldId}`],
    [
        "an event's bases",
        "event_progress",
        ({ eventId, worldId }) => `/events/${eventId}/leaderboard?worldId=${worldId}`,
    ],
    [
        "an event's alliances",
        "event_alliance_points",
        ({ eventId, worldId }) =>
            `/events/${eventId}/leaderboard?scope=alliance&worldId=${worldId}`,
    ],
    [
        "an event's worlds",
        "event_world_points",
        ({ eventId }) => `/events/${eventId}/leaderboard?scope=world`,
    ],
];

const power = ({ baseId }: Server) => `/bases/${baseId}/leaderboards/power`;

/** Holds every read of `table` while `work` runs. */
async function holding<T>(table: string, work: () => Promise<T>): Promise<T> {
    const holder = await database.$client.connect();
    try {
        await holder.query(`begin; lock table ${table} in access exclusive mode`);
        return await work();
    } finally {
        await holder.query("rollback");
        holder.release();
    }
}

describe("heavy reads leave connections for the rest", () => {
    it.each(HEAVY)("%s", async (_name, table, urlOf) => {
        const server = await startServer();

        const reads = await holding(table, async () => {
            // More than the pool has connections.
            const started = Array.from({ length: 12 }, () => server.get(urlOf(server)));
            await expectSessions(database, WAITS_FOR_LOCK, PLACES);

            // Each of these needs a connection, and more than one time.
            for (let round = 0; round < 3; round++) {
                expect(await server.get(`/map/info?worldId=${server.worldId}`)).toBe(200);
            }
            await expectSessions(database, WAITS_FOR_LOCK, PLACES);

            return started;
        });

        expect(await Promise.all(reads)).toEqual(reads.map(() => 200));
    });

    it("all kinds together, while a save goes on", async () => {
        const server = await startServer();
        const urls = HEAVY.filter(([, table]) => table === "alliances").map(([, , urlOf]) =>
            urlOf(server)
        );

        const reads = await holding("alliances", async () => {
            const started = [...urls, ...urls, ...urls].map(server.get);
            await expectSessions(database, WAITS_FOR_LOCK, PLACES);

            expect(await server.save()).toBe(201);
            await expectSessions(database, WAITS_FOR_LOCK, PLACES);

            return started;
        });

        expect(await Promise.all(reads)).toEqual(reads.map(() => 200));
    });

    it("but a small part of the map doesn't wait for them", async () => {
        const server = await startServer({ databasePoolSize: 4 });
        const part = `/map?worldId=${server.worldId}&${LIGHT_PART}`;

        const board = await holding("event_world_points", async () => {
            const held = server.get(`/events/${server.eventId}/leaderboard?scope=world`);
            await expectSessions(database, WAITS_FOR_LOCK, 1);

            expect(await server.get(part)).toBe(200);

            return [held];
        });

        expect(await Promise.all(board)).toEqual([200]);
    });
});

/** Creates something as the operator, and gives its id. */
async function operate({ app }: Server, url: string, payload: object): Promise<string> {
    const made = await app.inject({ method: "POST", url, headers: OPERATOR, payload });
    expect(made.statusCode, made.body).toBe(201);

    return made.json<{ id: string }>().id;
}

/** A match between the player's world and a new one. */
async function createMatch(server: Server) {
    const worldIds = [server.worldId, await operate(server, "/admin/worlds", {})];
    // The fixture's weekly format has three.
    const windowIds = [server.eventId];
    while (windowIds.length < 3) {
        windowIds.push(await operate(server, "/admin/event-windows", server.window));
    }
    const matchId = await operate(server, "/admin/matches", {
        formatId: "weekly",
        worldIds,
        windowIds,
    });

    return { matchId, worldIds };
}

it("waits with a map of as many tiles as a light one that has room for more bases", async () => {
    const directory = await copyFixturePack();
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const map = { width: 100, height: 100, secondsPerTile: 10, baseSize: 1, spawns: [], nodes: [] };
    await writeFile(join(directory, "map.json"), JSON.stringify(map));
    await writeFile(join(directory, "encounters.json"), "[]");
    const server = await startServer({
        contentPackDir: directory,
        databasePoolSize: 4,
        databaseLimits: { ...PATIENT, connectionMs: MS_PER_SECOND },
    });

    const board = await holding("event_world_points", async () => {
        const held = server.get(`/events/${server.eventId}/leaderboard?scope=world`);
        await expectSessions(database, WAITS_FOR_LOCK, 1);

        expect(await server.get(`/map?worldId=${server.worldId}&${LIGHT_PART}`)).toBe(503);
        expect(server.reasons).toEqual(["heavy_read_limit"]);

        return [held];
    });

    expect(await Promise.all(board)).toEqual([200]);
});

it("reads the standings of a match in the same line, one window after the other", async () => {
    const server = await startServer({ databasePoolSize: 4 });
    const { matchId } = await createMatch(server);

    const reads = await holding("event_world_points", async () => {
        const started = [server.get(`/matches/${matchId}`), server.get(`/matches/${matchId}`)];
        await expectSessions(database, WAITS_FOR_LOCK, 1);
        expect(await server.get(`/map/info?worldId=${server.worldId}`)).toBe(200);
        await expectSessions(database, WAITS_FOR_LOCK, 1);

        return started;
    });

    expect(await Promise.all(reads)).toEqual([200, 200]);
});

it("closes a season while players' lists hold every place", async () => {
    const server = await startServer({
        databasePoolSize: 4,
        databaseLimits: { ...PATIENT, connectionMs: MS_PER_SECOND },
    });
    const { matchId, worldIds } = await createMatch(server);
    const seasonId = await operate(server, "/admin/seasons", {
        tiers: [worldIds],
        promote: 0,
        demote: 0,
        matchIds: [matchId],
        phases: [
            {
                name: "only",
                startsAt: new Date().toISOString(),
                endsAt: addMilliseconds(new Date(), 1000 * MS_PER_SECOND).toISOString(),
                ranked: true,
            },
        ],
    });

    const lists = await holding("alliances", async () => {
        const list = server.get(power(server));
        await expectSessions(database, WAITS_FOR_LOCK, 1);

        const closed = await server.app.inject({
            method: "POST",
            url: `/admin/seasons/${seasonId}/close`,
            headers: OPERATOR,
        });
        expect(closed.statusCode, closed.body).toBe(200);

        return [list];
    });

    expect(await Promise.all(lists)).toEqual([200]);
});

it("refuses a heavy read that waits too long, and goes on with the next", async () => {
    const server = await startServer({
        databasePoolSize: 4,
        databaseLimits: { ...PATIENT, connectionMs: MS_PER_SECOND },
    });

    const running = await holding("alliances", async () => {
        const first = server.get(power(server));
        await expectSessions(database, WAITS_FOR_LOCK, 1);

        const late = await server.app.inject({ url: power(server), headers: server.headers });
        expect(late.statusCode).toBe(503);
        expect(late.headers["retry-after"]).toBe("2");
        expect(late.json()).toEqual({ error: "SERVER_BUSY", message: expect.any(String) });
        expect(server.reasons).toEqual(["heavy_read_limit"]);

        return [first];
    });

    expect(await Promise.all(running)).toEqual([200]);
    expect(await server.get(power(server))).toBe(200);
});

it("takes turns with the background work in the smallest pool", async () => {
    const server = await startServer({
        databasePoolSize: 3,
        databaseLimits: { ...PATIENT, connectionMs: MS_PER_SECOND },
        // Nothing else reads the table that this test locks.
        eventFreezePollMs: 10,
    });

    await holding("event_windows", async () => {
        await expectSessions(database, WAITS_FOR_LOCK, 1);

        expect(await server.get(power(server))).toBe(503);
        expect(server.reasons).toEqual(["heavy_read_limit"]);
        expect(await server.get(`/map/info?worldId=${server.worldId}`)).toBe(200);
    });

    await expect.poll(() => server.get(power(server)), WAIT).toBe(200);
});

/** Starts a request over HTTP on the server's port; `hangUp` ends its connection. */
async function send({ app, headers }: Server, url: string) {
    const address = app.server.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;
    const outgoing = httpRequest({ host: "127.0.0.1", port, path: url, headers, agent: false });
    const status = new Promise<number | "closed">((resolve) => {
        outgoing.on("response", (response) => {
            response.resume();
            response.on("end", () => resolve(response.statusCode ?? 0));
        });
        outgoing.on("error", () => resolve("closed"));
    });
    outgoing.end();

    return { status, hangUp: () => outgoing.destroy() };
}

it("gives no place to a client that hung up while it waited", async () => {
    const server = await startServer({ databasePoolSize: 4 });
    await server.app.listen({ host: "127.0.0.1", port: 0 });
    const before = server.arrived.count;

    const running = await holding("alliances", async () => {
        const first = await send(server, power(server));
        await expectSessions(database, WAITS_FOR_LOCK, 1);

        const gone = await send(server, power(server));
        await vi.waitFor(() => expect(server.arrived.count).toBe(before + 2), WAIT);
        gone.hangUp();

        expect(await gone.status).toBe("closed");
        // It leaves the line at once, while the first still holds the only place.
        await vi.waitFor(() => expect(server.reasons).toEqual(["hung_up"]), WAIT);

        return first;
    });

    expect(await running.status).toBe(200);
});

it("finishes those in line when the server stops", async () => {
    const server = await startServer({ databasePoolSize: 4 });
    await server.app.listen({ host: "127.0.0.1", port: 0 });
    const before = server.arrived.count;

    const { statuses, closed } = await holding("alliances", async () => {
        const running = await send(server, power(server));
        await expectSessions(database, WAITS_FOR_LOCK, 1);
        const waiting = await send(server, power(server));
        await vi.waitFor(() => expect(server.arrived.count).toBe(before + 2), WAIT);

        return {
            statuses: Promise.all([running.status, waiting.status]),
            closed: server.app.close(),
        };
    });

    expect(await statuses).toEqual([200, 200]);
    await closed;
});

it("refuses those in line when their turn comes after the clock was wrong", async () => {
    const clock = { aheadMs: 0 };
    const server = await startServer({
        databasePoolSize: 4,
        packActiveCheckMs: 20,
        maxClockDifferenceMs: 2500,
        clock: { now: () => addMilliseconds(new Date(), clock.aheadMs) },
    });
    const readiness = async () => (await server.app.inject({ url: "/ready" })).statusCode;

    const { running, waiting } = await holding("alliances", async () => {
        const first = server.get(power(server));
        await expectSessions(database, WAITS_FOR_LOCK, 1);
        const second = server.app.inject({ url: power(server), headers: server.headers });
        // A later one gets through as far as the line, so the second is in it.
        expect(await server.get(`/map/info?worldId=${server.worldId}`)).toBe(200);

        clock.aheadMs = 60 * MS_PER_SECOND;
        await expect.poll(readiness, WAIT).toBe(503);
        clock.aheadMs = 0;
        await expect.poll(readiness, WAIT).toBe(200);

        return { running: first, waiting: second.then((answer) => answer) };
    });

    expect(await running).toBe(200);
    const refused = await waiting;
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ error: "CLOCK_WRONG" });
});
