import {
    LiveService,
    sessionsTopic,
    type ArrivalContext,
    type LiveHello,
} from "@4x-engine/application";
import { transferArrival, type LiveEnvelope, type Transfer } from "@4x-engine/core";
import {
    LIVE_RELAY_APPLICATION_NAME,
    PgLiveRelay,
    PgUnitOfWork,
    schema,
    type Connection,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket, type RawData } from "ws";

import type { AppConfig } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { addArrival, testArrival, testKind } from "./arrival-kinds.js";
import { fixturePack } from "./content-packs.js";
import { delayLiveMessages } from "./late-live-messages.js";
import { createApp } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    startPostgres,
    terminateSessions,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** The smallest pool a server boots with (see DATABASE_POOL_SIZE). */
const SMALLEST_POOL = 3;

/** How the test's own connections name themselves: the rest are a server's. */
const TEST = "the test";
const RELAY_SESSIONS = `application_name = '${LIVE_RELAY_APPLICATION_NAME}'`;
/** Those of a server's pool and of its pack check. */
const SERVER_SESSIONS = `application_name not in ('${TEST}', '${LIVE_RELAY_APPLICATION_NAME}')`;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    delayLiveMessages();
    databaseUrl = await postgres.createDatabase();
    const url = new URL(databaseUrl);
    url.searchParams.set("application_name", TEST);
    database = connectForTest(url.href);
});

type Player = Awaited<ReturnType<typeof player>>;

async function player(app: FastifyInstance) {
    const { accountId, accessToken, headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);
    const {
        rows: [session],
    } = await database.execute<{ id: string }>(
        `select id from sessions where account_id = '${accountId}'`
    );

    return {
        accountId,
        sessionId: session.id,
        accessToken,
        headers,
        baseId: founded.json<{ id: string }>().id,
    };
}

/** Holds what the kind does to the arrivals of these bases until `release`. */
function gate() {
    const held = new Set<string>();
    const entered = Promise.withResolvers<void>();
    const open = Promise.withResolvers<void>();
    onTestFinished(() => open.resolve());

    return {
        held,
        entered: entered.promise,
        release: () => open.resolve(),
        async pass({ arrival }: ArrivalContext) {
            if (arrival.baseIds.some((baseId) => held.has(baseId))) {
                entered.resolve();
                await open.promise;
            }
        },
    };
}

/**
 * A listening server with the smallest pool, every loop and live updates. Its kind files a report
 * and ends the session of the base's player, which its live socket hears of.
 */
async function startServer(config: Partial<AppConfig> = {}) {
    const holds = gate();
    const players = new Map<string, Player>();
    const kind = testKind({
        beforeApply: (context) => holds.pass(context),
        afterApply: ({ arrival, repositories }) => {
            const { accountId, sessionId } = players.get(arrival.baseIds[0])!;
            repositories.domainEvents.publish("account.sessions-revoked", {
                accountId,
                sessionIds: [sessionId],
                reason: "logout",
            });
        },
    });
    const app = await createApp({
        databaseUrl,
        contentPackDir: fixturePack,
        authSecret: "test",
        databasePoolSize: SMALLEST_POOL,
        // A request that finds no connection fails, and what waits for a lock waits for the test.
        databaseLimits: {
            connectionMs: 10_000,
            lockMs: 50_000,
            queryMs: 50_000,
            transactionMs: 50_000,
        },
        packActiveCheckMs: 20,
        arrivalsPollMs: 20,
        eventFreezePollMs: 20,
        live: { pingIntervalMs: 600_000, relayRetryMs: 20 },
        arrivalKinds: [kind],
        ...config,
    });
    onTestFinished(() => app.close());
    // Runs after the server's own hook, which tells every loop to stop.
    const stopping = Promise.withResolvers<void>();
    app.addHook("preClose", async () => stopping.resolve());
    // Runs right before the server's own, which waits for the loops and closes the connections.
    const ending = Promise.withResolvers<void>();
    app.addHook("onClose", async () => ending.resolve());
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;

    return {
        app,
        kind,
        holds,
        stopping: stopping.promise,
        ending: ending.promise,
        async player() {
            const founded = await player(app);
            players.set(founded.baseId, founded);
            return founded;
        },
        /** Opens the player's live socket, and waits for its hello. */
        async connect({ baseId, accessToken }: Player) {
            const socket = new WebSocket(`ws://127.0.0.1:${port}/live?baseId=${baseId}`, {
                headers: { authorization: `Bearer ${accessToken}` },
            });
            onTestFinished(() => socket.terminate());
            const types: Array<string> = [];
            const hello = new Promise<LiveHello>((resolve) =>
                socket.once("message", (data) => resolve(JSON.parse(textOf(data))))
            );
            socket.on("message", (data) => types.push(JSON.parse(textOf(data)).type));
            socket.on("error", () => {});
            const closed = new Promise<number>((resolve) => socket.on("close", resolve));
            await expect.poll(() => types[0], WAIT).toBe("hello");

            return { types, hello: await hello, closed };
        },
    };
}

function textOf(data: RawData): string {
    return Array.isArray(data) ? Buffer.concat(data).toString() : Buffer.from(data).toString();
}

/** Adds an arrival of the player's base, due now. */
const arrive = ({ baseId }: Player) =>
    new PgUnitOfWork(database).run((repositories) =>
        addArrival(repositories, testArrival({ dueAt: new Date(), baseIds: [baseId] }))
    );

const waitingIds = async () =>
    (await database.select({ id: schema.arrivals.id }).from(schema.arrivals)).map(({ id }) => id);

/** Holds the lane of the loops but arrivals, as a long maintenance step does, until released. */
async function holdOtherLane() {
    const holder = await database.$client.connect();
    let released = false;
    const release = async () => {
        if (!released) {
            released = true;
            await holder.query("commit");
            holder.release();
        }
    };
    onTestFinished(release);
    await holder.query("begin; lock table event_freeze_cursor in access exclusive mode");
    await expectSessions(database, `wait_event_type = 'Lock' and ${SERVER_SESSIONS}`, 1);

    return release;
}

it("keeps arrivals, the other loops, live updates and requests from waiting for each other in the smallest pool", async () => {
    const server = await startServer();
    const [watching, landing, slow] = [
        await server.player(),
        await server.player(),
        await server.player(),
    ];
    const watchingSocket = await server.connect(watching);
    const landingSocket = await server.connect(landing);

    // The other lane is busy, and the check of the sockets' sessions queues behind it.
    const release = await holdOtherLane();
    expect(await terminateSessions(database, RELAY_SESSIONS)).toBe(1);
    await expect.poll(() => watchingSocket.types, WAIT).toContain("resync");

    // An arrival is applied all the same, and what it publishes reaches the socket.
    await arrive(landing);
    expect(await landingSocket.closed).toBe(4002);
    expect(await waitingIds()).toEqual([]);

    // With the arrivals' lane held as well, one connection is left, which requests share.
    server.holds.held.add(slow.baseId);
    await arrive(slow);
    await server.holds.entered;
    const answers = await Promise.all(
        Array.from({ length: 8 }, () =>
            server.app.inject({ url: `/bases/${watching.baseId}`, headers: watching.headers })
        )
    );
    expect(answers.map(({ statusCode }) => statusCode)).toEqual(answers.map(() => 200));
    // A socket's hello is a request too.
    await server.connect(watching);

    // The pool, and the two connections that the docs add for each server: no more.
    await expectSessions(database, SERVER_SESSIONS, SMALLEST_POOL + 1);
    await expectSessions(database, RELAY_SESSIONS, 1);

    server.holds.release();
    await expect.poll(waitingIds, WAIT).toEqual([]);
    await release();
});

it("sends what an arrival published also when a player's request applied it", async () => {
    const server = await startServer({ arrivalsPollMs: undefined });
    const landing = await server.player();
    const socket = await server.connect(landing);
    const arrival = await arrive(landing);

    const answer = await server.app.inject({
        url: `/bases/${landing.baseId}`,
        headers: landing.headers,
    });

    expect(answer.statusCode).toBe(200);
    expect(server.kind.applied).toEqual([arrival]);
    expect(await socket.closed).toBe(4002);
});

it.each(["the worker", "a request"])(
    "shows a transfer in the hellos of both sides alike once %s landed it",
    async (lander) => {
        const server = await startServer({
            arrivalsPollMs: lander === "the worker" ? 20 : undefined,
        });
        const [sender, receiver] = [await server.player(), await server.player()];
        const before = [await server.connect(sender), await server.connect(receiver)];
        const arrivesAt = new Date();
        const transfer: Transfer = {
            id: crypto.randomUUID(),
            fromBaseId: sender.baseId,
            toBaseId: receiver.baseId,
            sent: { beta: 5 },
            delivered: { beta: 5 },
            sentAt: arrivesAt,
            arrivesAt,
        };
        await new PgUnitOfWork(database).run(async ({ arrivals, bases, transfers }) => {
            await bases.lockByIds([sender.baseId, receiver.baseId]);
            await transfers.insert(transfer);
            await arrivals.add(transferArrival(transfer));
        });

        if (lander === "a request") {
            const { baseId, headers } = receiver;
            const answer = await server.app.inject({ url: `/bases/${baseId}`, headers });
            expect(answer.statusCode).toBe(200);
        }
        await expect.poll(waitingIds, WAIT).toEqual([]);

        const after = [await server.connect(sender), await server.connect(receiver)];
        for (const [index, { hello }] of after.entries()) {
            expect(hello).toMatchObject({
                base: { version: before[index].hello.base.version + 1 },
                inbox: { unread: 1, latestId: transfer.id },
            });
        }
    }
);

it("ends every loop, the live reads and the relay when it stops, and sends what the last arrival published", async () => {
    const server = await startServer();
    const [landing, next] = [await server.player(), await server.player()];
    const socket = await server.connect(landing);
    const release = await holdOtherLane();
    // A check of the sockets' sessions waits behind it.
    expect(await terminateSessions(database, RELAY_SESSIONS)).toBe(1);
    await expect.poll(() => socket.types, WAIT).toContain("resync");
    const other = new PgLiveRelay(databaseUrl, { timeoutMs: 10_000, onProblem: () => {} });
    onTestFinished(() => other.close());
    await other.start();
    const heard: Array<LiveEnvelope> = [];
    other.subscribe(sessionsTopic(landing.accountId), (envelope) => heard.push(envelope));
    server.holds.held.add(landing.baseId);
    const first = await arrive(landing);
    await server.holds.entered;
    const second = await arrive(next);

    const closing = server.app.close();
    await server.stopping;
    await release();
    // The arrival is still in progress when the server starts to close its connections.
    await server.ending;
    // Its relay stays open for what the arrival publishes, beside the other server's.
    await expectSessions(database, RELAY_SESSIONS, 2);
    server.holds.release();
    await closing;

    expect(await socket.closed).toBe(1012);
    expect(server.kind.applied).toEqual([first]);
    expect(await waitingIds()).toEqual([second]);
    await expect.poll(() => heard, WAIT).toMatchObject([{ data: { reason: "logout" } }]);
    await expectSessions(database, SERVER_SESSIONS, 0);
    // Only the other server's.
    await expectSessions(database, RELAY_SESSIONS, 1);
});

it("keeps applying arrivals and stops at once while the read of all live bases fails again and again", async () => {
    const server = await startServer();
    const [watching, landing] = [await server.player(), await server.player()];
    const socket = await server.connect(watching);
    const reads = vi
        .spyOn(LiveService.prototype, "alliancesOf")
        .mockRejectedValue(new Error("unreadable"));
    onTestFinished(() => vi.restoreAllMocks());

    expect(await terminateSessions(database, RELAY_SESSIONS)).toBe(1);
    await expect.poll(() => reads.mock.calls.length, WAIT).toBeGreaterThan(1);
    await arrive(landing);
    await expect.poll(waitingIds, WAIT).toEqual([]);
    // The loops that share its lane still get their turn: a freeze pass comes to its lock.
    const release = await holdOtherLane();
    await release();
    expect(socket.types).toContain("resync");

    // It waits to be tried again by now, for longer each time.
    await server.app.close();
    expect(await socket.closed).toBe(1012);
    const made = reads.mock.calls.length;
    await expectSessions(database, SERVER_SESSIONS, 0);
    expect(reads.mock.calls).toHaveLength(made);
});
