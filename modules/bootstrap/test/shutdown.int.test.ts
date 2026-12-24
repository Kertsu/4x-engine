import { readFile, rm } from "node:fs/promises";
import { Agent, request } from "node:http";
import { connect as openSocket } from "node:net";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import { membershipTopic } from "@4x-engine/application";
import { encodeLiveMessage, LIVE_CHANNEL, schema, type Connection } from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";

import { copyFixturePack, fixturePack, writePackInfo } from "./content-packs.js";
import { spawnServer, START_LIMIT } from "./server-process.js";
import {
    connectForTest,
    expectSessions,
    insertOldRows,
    startPostgres,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** So that only the shutdown limit can end a request the test keeps waiting. */
const PATIENT = {
    DATABASE_LOCK_TIMEOUT_SECONDS: "300",
    DATABASE_QUERY_TIMEOUT_SECONDS: "300",
    DATABASE_TRANSACTION_TIMEOUT_SECONDS: "300",
};

/** How long Fastify waits for each `preClose` hook. */
const FASTIFY_HOOK_LIMIT_MS = 10_000;

/** What SHUTDOWN_TIMEOUT_SECONDS is when it isn't set. */
const DEFAULT_SHUTDOWN_LIMIT_MS = 20_000;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

type Answer = { status: number | undefined; connection: string | undefined; body: string };

/** Sends a request on a connection that `agent` keeps open afterwards. */
function send(agent: Agent, url: string, path: string, token?: string): Promise<Answer> {
    return new Promise((resolve, reject) => {
        const headers = {
            "content-type": "application/json",
            "idempotency-key": crypto.randomUUID(),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
        };
        const sent = request(`${url}${path}`, { method: "POST", agent, headers }, (response) => {
            let body = "";
            response.on("data", (chunk: Buffer) => (body += chunk.toString()));
            response.on("end", () =>
                resolve({
                    status: response.statusCode,
                    connection: response.headers.connection,
                    body,
                })
            );
        });
        sent.on("error", reject);
        sent.end(JSON.stringify({}));
    });
}

function keepAliveAgent(): Agent {
    const agent = new Agent({ keepAlive: true });
    onTestFinished(() => agent.destroy());
    return agent;
}

async function isRefused(url: string): Promise<boolean> {
    const { hostname, port } = new URL(url);
    return new Promise((resolve) => {
        const socket = openSocket({ host: hostname, port: Number(port) });
        socket.once("connect", () => resolve(false)).once("error", () => resolve(true));
        socket.once("connect", () => socket.destroy());
    });
}

/** A connection of its own, which sends only what the test writes. An error only closes it. */
function openConnection(url: string) {
    const socket = openSocket({ host: "127.0.0.1", port: Number(new URL(url).port) });
    onTestFinished(() => void socket.destroy());
    let received = "";
    socket.on("data", (chunk: Buffer) => (received += chunk.toString()));
    socket.on("error", () => {});
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));

    return {
        /** Resolves once it is open. */
        connected: new Promise<void>((resolve) => socket.once("connect", resolve)),
        closed,
        received: () => received,
        write: (text: string) => void socket.write(text),
        /** Asks for a route that doesn't exist: the answer is a 404 that keeps it open. */
        request: () => socket.write("GET /unknown HTTP/1.1\r\nhost: localhost\r\n\r\n"),
    };
}

/** Locks `table` until the returned function is called. */
async function lockTable(table: string): Promise<() => Promise<void>> {
    const blocker = await database.$client.connect();
    await blocker.query(`begin; lock table ${table} in access exclusive mode`);

    return async () => {
        await blocker.query("rollback");
        blocker.release();
    };
}

it("finishes the request in progress, refuses new ones and exits with 0", async () => {
    const server = spawnServer(databaseUrl, PATIENT);
    const url = await server.listening();
    // Neither an idle keep-alive connection nor one that never sent anything may hold it up.
    expect((await send(keepAliveAgent(), url, "/accounts")).status).toBe(201);
    const silent = openSocket({ host: "127.0.0.1", port: Number(new URL(url).port) });
    onTestFinished(() => silent.destroy());
    silent.on("error", () => {});
    await new Promise((resolve) => silent.once("connect", resolve));
    const unlock = await lockTable("accounts");
    const inProgress = send(keepAliveAgent(), url, "/accounts");
    await expectSessions(database, "wait_event_type = 'Lock'", 1);

    server.child.kill("SIGTERM");
    await expect.poll(() => isRefused(url), WAIT).toBe(true);
    server.child.kill("SIGTERM");
    server.child.kill("SIGINT");
    expect(server.isRunning()).toBe(true);
    await unlock();

    expect(await inProgress).toMatchObject({ status: 201, connection: "close" });
    expect(await server.exited).toBe(0);
    expect(server.output()).toContain("shutdown complete");
}, 120_000);

it("exits with 1 after the time limit when a request is stuck", async () => {
    const server = spawnServer(databaseUrl, { ...PATIENT, SHUTDOWN_TIMEOUT_SECONDS: "1" });
    const url = await server.listening();
    const unlock = await lockTable("accounts");
    const stuck = send(keepAliveAgent(), url, "/accounts").catch((error: unknown) => error);
    await expectSessions(database, "wait_event_type = 'Lock'", 1);

    server.child.kill("SIGINT");

    expect(await server.exited).toBe(1);
    expect(server.output()).toContain("exiting anyway");
    expect(await stuck).toBeInstanceOf(Error);
    await unlock();
}, 120_000);

/** Fills the map, so that `GET /map` answers with 10 MB: more than the system buffers for it. */
const MAP_BASES = 40_000;

/** Asks for the full map of a new account's world, and reads only what the test lets it. */
async function askForLargeMap(url: string) {
    const agent = keepAliveAgent();
    const { accessToken } = JSON.parse((await send(agent, url, "/accounts")).body);
    await send(agent, url, "/bases", accessToken);
    const [{ id: worldId }] = await database.select().from(schema.worlds);
    await database.execute(`
        create table copies as
            select i, gen_random_uuid() as id from generate_series(1, ${MAP_BASES}) i;
        insert into accounts (id, created_at) select id, now() from copies;
        insert into bases (id, account_id, name, home_world_id, map_world_id, resources,
                resources_at, buildings, x, y, version)
            select copies.id, copies.id, 'copy ' || i, home_world_id, map_world_id, resources,
                resources_at, buildings, -i, -1, version
            from bases, copies;
    `);

    const socket = openSocket({ host: "127.0.0.1", port: Number(new URL(url).port) });
    onTestFinished(() => void socket.destroy());
    socket.on("error", () => {});
    const chunks: Array<Buffer> = [];
    const started = new Promise<void>((resolve) =>
        socket.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
            // It takes the next piece only when it is told to.
            socket.pause();
            resolve();
        })
    );
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.write(textOf(`GET /map?worldId=${worldId}`, `authorization: Bearer ${accessToken}`));
    await started;

    return {
        /** Reads all there is, a piece every few milliseconds, until the server closes. */
        readSlowly: async () => {
            const timer = setInterval(() => socket.resume(), 5);
            await closed;
            clearInterval(timer);
        },
        /** How much of the body arrived, and how long the server said it is. */
        body: () => {
            const text = Buffer.concat(chunks);
            const start = text.indexOf("\r\n\r\n") + 4;
            const length = /content-length: (\d+)/i.exec(text.toString("latin1", 0, start))?.[1];

            return { received: text.length - start, length: Number(length) };
        },
    };
}

it("sends the whole of a large answer that a slow client is still reading", async () => {
    const server = spawnServer(databaseUrl);
    const url = await server.listening();
    const map = await askForLargeMap(url);

    server.child.kill("SIGTERM");
    await vi.waitUntil(() => server.output().includes("shutting down"), WAIT);
    await map.readSlowly();

    const { received, length } = map.body();
    expect(length).toBeGreaterThan(MAP_BASES * 100);
    expect(received).toBe(length);
    expect(await server.exited).toBe(0);
    expect(server.output()).toContain("shutdown complete");
}, 120_000);

it("exits with 1 after the time limit when a client doesn't read its answer", async () => {
    const server = spawnServer(databaseUrl, { SHUTDOWN_TIMEOUT_SECONDS: "2" });
    const map = await askForLargeMap(await server.listening());

    server.child.kill("SIGTERM");

    expect(await server.exited).toBe(1);
    expect(server.output()).toContain("exiting anyway");
    const { received, length } = map.body();
    expect(received).toBeLessThan(length);
}, 120_000);

it("stops a maintenance pass after the step in progress", async () => {
    const server = spawnServer(databaseUrl, { ...PATIENT, PRUNE_INTERVAL_MINUTES: "0.02" });
    const url = await server.listening();
    const agent = keepAliveAgent();
    const { accessToken } = JSON.parse((await send(agent, url, "/accounts")).body);
    const { id } = JSON.parse((await send(agent, url, "/bases", accessToken)).body);
    // The pass sees these rows only once its step can go on.
    await database.transaction(async (transaction) => {
        await transaction.execute("lock table spawn_arrivals in access exclusive mode");
        await insertOldRows(transaction, id);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);

        server.child.kill("SIGTERM");
        await expect.poll(() => isRefused(url), WAIT).toBe(true);
        expect(server.isRunning()).toBe(true);
    });

    expect(await server.exited).toBe(0);
    expect(server.output()).toContain("maintenance stopped for shutdown");
    expect(server.output()).not.toContain("maintenance failed");
    expect(await database.select().from(schema.allianceMemberships)).toHaveLength(1);
}, 120_000);

/** An open live socket of a new account, once it has its hello. */
async function connectLive(url: string) {
    const agent = keepAliveAgent();
    const { accessToken } = JSON.parse((await send(agent, url, "/accounts")).body);
    const { id } = JSON.parse((await send(agent, url, "/bases", accessToken)).body);
    const socket = new WebSocket(`${url.replace("http", "ws")}/live?baseId=${id}`, {
        headers: { authorization: `Bearer ${accessToken}` },
    });
    onTestFinished(() => socket.terminate());
    const messages: Array<string> = [];
    socket.on("message", (data: Buffer) => messages.push(data.toString()));
    const closed = new Promise<number>((resolve) => socket.once("close", resolve));
    await vi.waitUntil(() => messages.length === 1, WAIT);

    return {
        /** The close code. */
        closed,
        /** From now on it reads nothing, so it never answers the server's close. */
        stopReading: () => socket.pause(),
        /**
         * Tells the server that its relay missed messages. Resolves once it has asked for the
         * check of its sockets' sessions, which it does together with the resync.
         */
        missMessages: async () => {
            await database.execute(`select pg_notify('${LIVE_CHANNEL}', '{"missed":true}')`);
            await vi.waitUntil(() => messages.some((text) => text.includes("resync")), WAIT);
        },
        /** Tells the server that its base's alliance changed, so it reads that base's again. */
        changeMembership: async () => {
            const notice = { type: "membership.changed", cursor: 1 };
            const payload = encodeLiveMessage(membershipTopic(id), notice);
            await database.$client.query("select pg_notify($1, $2)", [LIVE_CHANNEL, payload]);
        },
    };
}

it("exits with 0 when a connection is made while a live socket doesn't close", async () => {
    const server = spawnServer(databaseUrl);
    const url = await server.listening();
    const live = await connectLive(url);
    live.stopReading();

    const start = performance.now();
    server.child.kill("SIGTERM");
    await vi.waitUntil(() => server.output().includes("shutting down"), WAIT);
    const idle = openConnection(url);

    expect(await server.exited).toBe(0);
    expect(performance.now() - start).toBeLessThan(DEFAULT_SHUTDOWN_LIMIT_MS / 2);
    expect(server.output()).toContain("shutdown complete");
    await idle.closed;
}, 120_000);

it("answers what is in progress while a live socket doesn't close", async () => {
    const server = spawnServer(databaseUrl, PATIENT);
    const url = await server.listening();
    const live = await connectLive(url);
    live.stopReading();
    const keptAlive = openConnection(url);
    keptAlive.request();
    await vi.waitUntil(() => keptAlive.received().includes("404 Not Found"), WAIT);
    const unused = openConnection(url);
    await unused.connected;
    const unlock = await lockTable("accounts");
    const inProgress = send(keepAliveAgent(), url, "/accounts");
    await expectSessions(database, "wait_event_type = 'Lock'", 1);

    server.child.kill("SIGTERM");
    await vi.waitUntil(() => server.output().includes("shutting down"), WAIT);
    const late = openConnection(url);
    keptAlive.request();
    unused.request();
    // Neither waits for the request in progress.
    await Promise.all([keptAlive.closed, unused.closed]);
    expect(unused.received()).toMatch(/^HTTP\/1.1 503 [^]*connection: close/i);
    expect(server.isRunning()).toBe(true);
    await unlock();

    expect(await inProgress).toMatchObject({ status: 201, connection: "close" });
    expect(await server.exited).toBe(0);
    expect(server.output()).toContain("shutdown complete");
    await late.closed;
}, 120_000);

/** A request as text, for writing several at once. */
const textOf = (line: string, ...headers: ReadonlyArray<string>) =>
    [`${line} HTTP/1.1`, "host: localhost", ...headers, "", ""].join("\r\n");

const upgradeOf = (path: string) =>
    textOf(
        `GET ${path}`,
        "connection: Upgrade",
        "upgrade: websocket",
        "sec-websocket-version: 13",
        "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ=="
    );

const TIME = textOf("GET /time");
/** Without a token, so it is refused. */
const LIVE = upgradeOf("/live");

it("answers a connect on an open connection with 503 while it stops", async () => {
    const server = spawnServer(databaseUrl, PATIENT);
    const url = await server.listening();
    const live = await connectLive(url);
    const open = openConnection(url);
    await open.connected;
    // It keeps the server, and so the open connection, until the connect has its answer.
    const unlock = await lockTable("accounts");
    const inProgress = send(keepAliveAgent(), url, "/accounts");
    await expectSessions(database, "wait_event_type = 'Lock'", 1);

    server.child.kill("SIGTERM");
    // From then on nothing takes an upgraded connection.
    expect(await live.closed).toBe(1012);
    open.write(LIVE);
    await open.closed;

    expect(open.received()).toMatch(/^HTTP\/1.1 503 [^]*connection: close/i);
    expect(server.isRunning()).toBe(true);
    await unlock();
    expect((await inProgress).status).toBe(201);
    expect(await server.exited).toBe(0);
}, 120_000);

it("exits with 0 at once whatever a client sent together with an upgrade", async () => {
    const server = spawnServer(databaseUrl);
    const url = await server.listening();
    const account = JSON.stringify({ name: "slow" });
    const post = textOf(
        "POST /accounts",
        "content-type: application/json",
        `content-length: ${account.length}`
    );
    const slow = openConnection(url);
    slow.write(post + account.slice(0, 5));
    const connections = [
        [TIME, LIVE],
        [TIME, TIME, LIVE],
        [TIME, LIVE, LIVE],
        [TIME, upgradeOf("/time")],
        [LIVE, TIME],
        [LIVE, LIVE],
        // Node answers this one itself, and Fastify the next, without a hook.
        [textOf("GET /time", "expect: nothing"), LIVE],
        [upgradeOf("/%zz")],
    ].map((requests) => {
        const connection = openConnection(url);
        connection.write(requests.join(""));
        return connection;
    });
    // The rest of a body that was still arriving, with an upgrade behind it.
    slow.write(account.slice(5) + LIVE);
    for (const { received } of [slow, ...connections]) {
        await vi.waitUntil(() => received().includes("HTTP/1.1"), WAIT);
    }

    const start = performance.now();
    server.child.kill("SIGTERM");

    expect(await server.exited).toBe(0);
    expect(performance.now() - start).toBeLessThan(DEFAULT_SHUTDOWN_LIMIT_MS / 2);
    expect(slow.received()).toContain("HTTP/1.1 201 Created");
}, 120_000);

it("exits with 1 at once when its pack is refused, whatever a client sent together", async () => {
    const active = spawnServer(databaseUrl);
    await active.listening();
    active.child.kill("SIGTERM");
    expect(await active.exited).toBe(0);
    // The version of the active pack, with another pack.json.
    const { version } = JSON.parse(await readFile(join(fixturePack, "pack.json"), "utf8"));
    const refusedPack = await copyFixturePack();
    onTestFinished(() => rm(refusedPack, { recursive: true, force: true }));
    await writePackInfo(refusedPack, { version, serverOnly: ["events.json"] });

    // It listens, but can't activate its pack yet.
    const unlock = await lockTable("pack_versions");
    const refused = spawnServer(databaseUrl, { CONTENT_PACK: refusedPack });
    const address = /http:\/\/127\.0\.0\.1:\d+/;
    await vi.waitUntil(() => address.test(refused.output()), START_LIMIT);
    const connection = openConnection(address.exec(refused.output())![0]);
    connection.write(TIME + LIVE);
    await vi.waitUntil(() => connection.received().includes("SERVER_STARTING"), WAIT);
    await unlock();

    // Nothing else ends it: a failed boot has no time limit.
    await vi.waitUntil(() => !refused.isRunning(), {
        timeout: DEFAULT_SHUTDOWN_LIMIT_MS / 2,
        interval: 20,
    });
    expect(await refused.exited).toBe(1);
    expect(refused.output()).toContain("PACK_VERSION_REUSED");
}, 120_000);

it("refuses new connections while a check of the live sessions is in progress", async () => {
    const server = spawnServer(databaseUrl, PATIENT);
    const url = await server.listening();
    const live = await connectLive(url);
    const unlock = await lockTable("sessions");
    await live.missMessages();
    await expectSessions(database, "wait_event_type = 'Lock'", 1);

    server.child.kill("SIGTERM");
    expect(await live.closed).toBe(1012);
    // One that is accepted and then sends nothing would hold up the shutdown.
    await expect.poll(() => isRefused(url), WAIT).toBe(true);
    expect(server.isRunning()).toBe(true);
    await unlock();

    expect(await server.exited).toBe(0);
    expect(server.output()).toContain("shutdown complete");
}, 120_000);

it("waits for a long check of the live sessions in progress", async () => {
    const server = spawnServer(databaseUrl, { ...PATIENT, SHUTDOWN_TIMEOUT_SECONDS: "60" });
    const url = await server.listening();
    const live = await connectLive(url);
    const unlock = await lockTable("sessions");
    await live.missMessages();
    await expectSessions(database, "wait_event_type = 'Lock'", 1);

    server.child.kill("SIGTERM");
    // Longer than Fastify lets a preClose hook take, after which closing fails.
    await setTimeout(FASTIFY_HOOK_LIMIT_MS + 1000);
    expect(server.isRunning()).toBe(true);
    await unlock();

    expect(await server.exited).toBe(0);
    expect(server.output()).toContain("shutdown complete");
    // It had the database until it ended.
    expect(server.output()).not.toContain("couldn't check the sessions");
}, 120_000);

it("doesn't start a check of the live sessions that waited behind a maintenance step", async () => {
    const server = spawnServer(databaseUrl, { ...PATIENT, PRUNE_INTERVAL_MINUTES: "0.02" });
    const url = await server.listening();
    const live = await connectLive(url);
    const unlockStep = await lockTable("spawn_arrivals");
    await expectSessions(database, "wait_event_type = 'Lock'", 1);
    // Held until the server has ended: the check would wait for it past the shutdown's limit.
    const unlockSessions = await lockTable("sessions");
    await live.missMessages();

    server.child.kill("SIGTERM");
    expect(await live.closed).toBe(1012);
    await unlockStep();

    expect(await server.exited).toBe(0);
    expect(server.output()).toContain("shutdown complete");
    // Not starting it is no problem to log.
    expect(server.output()).not.toContain("couldn't check the sessions");
    await unlockSessions();
}, 120_000);

it("waits for a read of the live alliances in progress, and refuses new connections", async () => {
    const server = spawnServer(databaseUrl, PATIENT);
    const url = await server.listening();
    const live = await connectLive(url);
    const unlock = await lockTable("alliance_memberships");
    await live.missMessages();
    await expectSessions(database, "wait_event_type = 'Lock'", 1);

    server.child.kill("SIGTERM");
    expect(await live.closed).toBe(1012);
    // One that is accepted and then sends nothing would hold up the shutdown.
    await expect.poll(() => isRefused(url), WAIT).toBe(true);
    expect(server.isRunning()).toBe(true);
    await unlock();

    expect(await server.exited).toBe(0);
    expect(server.output()).toContain("shutdown complete");
    // It had the database until it ended.
    expect(server.output()).not.toContain("couldn't read");
}, 120_000);

it("doesn't start a read of the live alliances that waited behind a maintenance step", async () => {
    const server = spawnServer(databaseUrl, { ...PATIENT, PRUNE_INTERVAL_MINUTES: "0.02" });
    const url = await server.listening();
    const live = await connectLive(url);
    const unlockStep = await lockTable("spawn_arrivals");
    await expectSessions(database, "wait_event_type = 'Lock'", 1);
    // Held until the server has ended: the read would wait for it past the shutdown's limit.
    const unlockAlliances = await lockTable("alliance_memberships");
    await live.missMessages();

    server.child.kill("SIGTERM");
    expect(await live.closed).toBe(1012);
    await unlockStep();

    expect(await server.exited).toBe(0);
    expect(server.output()).toContain("shutdown complete");
    await unlockAlliances();
}, 120_000);

it.each([
    {
        read: "the alliances of all live bases",
        problem: "couldn't read the alliances of live sockets",
        start: (live: Awaited<ReturnType<typeof connectLive>>) => live.missMessages(),
    },
    {
        read: "the alliance of one",
        problem: "couldn't read the alliance of a live socket's base",
        start: (live: Awaited<ReturnType<typeof connectLive>>) => live.changeMembership(),
    },
])(
    "stops while it waits to read $read again",
    async ({ problem, start }) => {
        const server = spawnServer(databaseUrl, { ...PATIENT, DATABASE_LOCK_TIMEOUT_SECONDS: "1" });
        const url = await server.listening();
        const live = await connectLive(url);
        const failedReads = () => server.output().split(problem).length - 1;
        // Held until the server has ended, so a read that it waited for would show.
        const unlock = await lockTable("alliance_memberships");
        await start(live);
        // The third pause takes 4 seconds, or for the read of all, 2 to 4.
        await vi.waitUntil(() => failedReads() === 3, { timeout: 40_000, interval: 20 });

        server.child.kill("SIGTERM");
        expect(await live.closed).toBe(1012);

        expect(await server.exited).toBe(0);
        expect(server.output()).toContain("shutdown complete");
        expect(failedReads()).toBe(3);
        await unlock();
    },
    120_000
);

it.each(["SIGTERM", "SIGINT"] as const)(
    "exits with 0 on %s while it boots",
    async (signal) => {
        const migrating = await database.$client.connect();
        await migrating.query("select pg_advisory_lock(4000000002)");
        const server = spawnServer(databaseUrl);
        await expectSessions(database, "wait_event = 'advisory'", 1, START_LIMIT);

        server.child.kill(signal);

        expect(await server.exited).toBe(0);
        expect(server.output()).not.toContain("Server listening");
        await migrating.query("select pg_advisory_unlock(4000000002)");
        migrating.release();
    },
    120_000
);
