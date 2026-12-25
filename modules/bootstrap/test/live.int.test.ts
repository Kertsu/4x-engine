import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { connect as openSocket } from "node:net";
import { fileURLToPath } from "node:url";

import { baseTopic, inboxTopic, type LiveHello } from "@4x-engine/application";
import type { LiveEnvelope, LiveMessage } from "@4x-engine/core";
import {
    LIVE_CHANNEL,
    LIVE_RELAY_APPLICATION_NAME,
    PgLiveRelay,
    schema,
    type Connection,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket, type ClientOptions, type RawData } from "ws";
import { z } from "zod";

import type { AppConfig } from "../src/app.js";
import { serverLogger } from "../src/log/server-logger.js";
import { createAccount } from "./accounts.js";
import { copyFixturePack, writePackInfo } from "./content-packs.js";
import { delayLiveMessages } from "./late-live-messages.js";
import { spawnServer } from "./server-process.js";
import { createApp } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    startPostgres,
    terminateSessions,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "operator" };
const MAINTENANCE = { authorization: "Bearer maintenance" };

/** Longer than any test, so that only the pings a test asks for are sent. */
const NO_PINGS_MS = 600_000;

/** Matches the relay's connection in `pg_stat_activity`. */
const RELAY_CONNECTION = `application_name = '${LIVE_RELAY_APPLICATION_NAME}'`;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
/** The test's own way in. */
let database: Connection["db"];
/** How far the servers' clock is ahead of the real one. */
let aheadMs = 0;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    delayLiveMessages();
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    aheadMs = 0;
});

type Server = { app: FastifyInstance; url: string };

/** A listening server with the live socket on, on the test's database. */
async function startServer(config: Partial<AppConfig> = {}): Promise<Server> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        adminToken: "admin",
        maintenanceToken: "maintenance",
        clock: { now: () => new Date(Date.now() + aheadMs) },
        ...config,
        live: { pingIntervalMs: NO_PINGS_MS, relayRetryMs: 20, ...config.live },
    });
    onTestFinished(() => app.close());
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;

    return { app, url: `ws://127.0.0.1:${port}` };
}

/** A copy of the fixture pack as a version of its own, removed when the test ends. */
async function newPack(info: Record<string, unknown> = {}): Promise<string> {
    const directory = await copyFixturePack();
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writePackInfo(directory, info);

    return directory;
}

/** Another server's relay on the test's database, for publishing as a listener would. */
async function startRelay(): Promise<PgLiveRelay> {
    const relay = new PgLiveRelay(databaseUrl, { timeoutMs: 10_000, onProblem: () => {} });
    onTestFinished(() => relay.close());
    await relay.start();

    return relay;
}

type Player = {
    accessToken: string;
    headers: { authorization: string };
    baseId: string;
};

/** A new account with a base in the first world. */
async function player(app: FastifyInstance): Promise<Player> {
    const { accessToken, headers } = await createAccount(app, `player-${crypto.randomUUID()}`);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);

    return { accessToken, headers, baseId: founded.json<{ id: string }>().id };
}

async function issueTicket(app: FastifyInstance, headers: object) {
    const issued = await app.inject({ method: "POST", url: "/live/ticket", headers });
    expect(issued.statusCode).toBe(201);

    return issued.json<{ ticket: string; expiresAt: string }>();
}

/** The ws:// URL of a server at an http:// one. */
const toWebSocket = (url: string) => url.replace("http", "ws");

/** The built server in a process of its own, with a player of it and a way to get tickets. */
async function startProcess() {
    const server = spawnServer(databaseUrl);
    const url = await server.listening();
    const signedUp = await fetch(`${url}/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "logged" }),
    });
    const { accessToken } = z.object({ accessToken: z.string() }).parse(await signedUp.json());
    const headers = { authorization: `Bearer ${accessToken}` };
    const founded = await fetch(`${url}/bases`, {
        method: "POST",
        headers: { ...headers, "idempotency-key": crypto.randomUUID() },
    });
    const { id: baseId } = z.object({ id: z.string() }).parse(await founded.json());
    const ticketOf = async () => {
        const issued = await fetch(`${url}/live/ticket`, { method: "POST", headers });
        return z.object({ ticket: z.string() }).parse(await issued.json()).ticket;
    };

    return { server, url, headers, accessToken, baseId, ticketOf };
}

/** An open socket and everything it got. */
type Client = {
    socket: WebSocket;
    messages: Array<LiveHello | LiveEnvelope | { type: string }>;
    pings: () => number;
    /** The close code and reason, once it has closed. */
    closed: Promise<{ code: number; reason: string }>;
    /** Waits until it has `count` messages, and returns them. */
    received: (count: number) => Promise<Array<unknown>>;
};

/** How a refused upgrade was answered. */
type Refusal = { status: number; body: { error: string } };

/**
 * Opens the live socket of `server` for `baseId`, with the bearer token or the ticket. Resolves
 * once it is open, and rejects with the HTTP answer when it is refused.
 */
function connectLive(
    server: Pick<Server, "url">,
    baseId: string,
    access: ({ accessToken: string } | { ticket: string }) & { query?: Record<string, string> },
    options: ClientOptions = {}
): Promise<Client> {
    const query = new URLSearchParams({ baseId, ...access.query });
    const headers: Record<string, string> = {};
    if ("ticket" in access) {
        query.set("ticket", access.ticket);
    } else {
        headers.authorization = `Bearer ${access.accessToken}`;
    }

    return connectTo(`${server.url}/live?${query}`, { headers, ...options });
}

/** Opens a socket at `url`, as `connectLive` does. */
function connectTo(url: string, options: ClientOptions = {}): Promise<Client> {
    const socket = new WebSocket(url, options);
    onTestFinished(() => socket.terminate());
    const messages: Client["messages"] = [];
    let pings = 0;
    socket.on("message", (data) => messages.push(JSON.parse(messageOf(data))));
    socket.on("ping", () => (pings += 1));
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        socket.on("close", (code, reason) => resolve({ code, reason: String(reason) }))
    );

    return new Promise((resolve, reject) => {
        socket.on("open", () =>
            resolve({
                socket,
                messages,
                pings: () => pings,
                closed,
                received: async (count) => {
                    await vi.waitUntil(() => messages.length >= count, WAIT);
                    return messages.slice(0, count);
                },
            })
        );
        socket.on("unexpected-response", (_request, response) => {
            let body = "";
            response.on("data", (chunk: Buffer) => (body += String(chunk)));
            response.on("end", () => {
                const refusal: Refusal = {
                    status: response.statusCode ?? 0,
                    body: JSON.parse(body),
                };
                reject(refusal);
            });
        });
        socket.on("error", (error) => reject(error));
    });
}

/** The headers that ask for a WebSocket. */
const WEBSOCKET = [
    "connection: Upgrade",
    "upgrade: websocket",
    "sec-websocket-version: 13",
    "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==",
];

/** A request as text, for writing several at once. */
const textOf = (line: string, ...headers: ReadonlyArray<string>) =>
    [`${line} HTTP/1.1`, "host: localhost", ...headers, "", ""].join("\r\n");

/** A connection that sends only what the test writes, and that only the server ends. */
function openConnection(server: Pick<Server, "url">) {
    const socket = openSocket({
        host: "127.0.0.1",
        port: Number(new URL(server.url).port),
        allowHalfOpen: true,
    });
    onTestFinished(() => void socket.destroy());
    let received = "";
    let ended = false;
    socket.on("data", (chunk: Buffer) => (received += chunk.toString()));
    socket.on("end", () => (ended = true));

    return {
        write: (text: string) => void socket.write(text, "latin1"),
        received: () => received,
        /** The status of each answer so far. */
        statuses: () =>
            [...received.matchAll(/HTTP\/1\.1 (\d{3})/g)].map(([, status]) => Number(status)),
        ended: () => ended,
    };
}

/** A message as text, whichever way `ws` hands it over. */
function messageOf(data: RawData): string {
    if (Array.isArray(data)) {
        return Buffer.concat(data).toString();
    }

    return Buffer.from(data).toString();
}

/** The refusal of a connect that must fail. */
async function refusalOf(connecting: Promise<Client>): Promise<Refusal> {
    return connecting.then(
        () => expect.fail("the socket opened"),
        (refusal: Refusal) => refusal
    );
}

const doorbell = (cursor: number): LiveMessage => ({ type: "test.rang", cursor });

describe("connecting", () => {
    it("says hello with the base's version and inbox, then passes on its topics only", async () => {
        const server = await startServer();
        const relay = await startRelay();
        const me = await player(server.app);
        const other = await player(server.app);

        const client = await connectLive(server, me.baseId, me);
        const [hello] = await client.received(1);
        expect(hello).toEqual({
            type: "hello",
            base: { id: me.baseId, version: expect.any(Number) },
            inbox: { unread: 0, latestId: null },
            alliance: null,
        });

        await relay.publish(baseTopic(other.baseId), doorbell(1));
        await relay.publish(inboxTopic(other.baseId), doorbell(2));
        await relay.publish(baseTopic(me.baseId), doorbell(3));
        await relay.publish(inboxTopic(me.baseId), { ...doorbell(4), data: { id: "r" } });

        expect((await client.received(3)).slice(1)).toEqual([
            { topic: baseTopic(me.baseId), type: "test.rang", cursor: 3 },
            { topic: inboxTopic(me.baseId), type: "test.rang", cursor: 4, data: { id: "r" } },
        ]);
    });

    it("loses nothing sent while it reads the hello, and sends it after the hello", async () => {
        const server = await startServer();
        const relay = await startRelay();
        const me = await player(server.app);
        // The hello waits for the inbox until the test lets go of it.
        const holder = await database.$client.connect();
        await holder.query("begin; lock table reports in access exclusive mode");

        const connecting = connectLive(server, me.baseId, me);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        await relay.publish(baseTopic(me.baseId), doorbell(1));
        await holder.query("rollback");
        holder.release();
        const client = await connecting;

        expect(await client.received(2)).toMatchObject([{ type: "hello" }, { cursor: 1 }]);
    });

    it("refuses with the errors of the other routes, and another's base like an unknown one", async () => {
        const server = await startServer();
        const me = await player(server.app);
        const other = await player(server.app);

        expect(await refusalOf(connectLive(server, me.baseId, { accessToken: "x" }))).toEqual({
            status: 401,
            body: expect.objectContaining({ error: "UNAUTHORIZED" }),
        });
        expect(await refusalOf(connectLive(server, "base-1", me))).toEqual({
            status: 400,
            body: expect.objectContaining({ error: "BAD_REQUEST" }),
        });
        const notFound = { status: 404, body: { error: "NOT_FOUND", message: "base not found" } };
        expect(await refusalOf(connectLive(server, other.baseId, me))).toEqual(notFound);
        expect(await refusalOf(connectLive(server, crypto.randomUUID(), me))).toEqual(notFound);
    });

    it.each([
        ["CLIENT_UPDATE_REQUIRED", { minClientVersion: { ios: "2" } }],
        ["PACK_OUTDATED", {}],
        ["CLOCK_WRONG", {}],
    ])(
        "ends the connection of an upgrade the whole server refuses with %s",
        async (error, info) => {
            const server = await startServer({
                contentPackDir: await newPack(info),
                packActiveCheckMs: 20,
                maxClockDifferenceMs: 2500,
            });
            if (error !== "CLIENT_UPDATE_REQUIRED") {
                if (error === "PACK_OUTDATED") {
                    await startServer({ contentPackDir: await newPack() });
                } else {
                    aheadMs = 86_400_000;
                }
                const ready = () => server.app.inject({ method: "GET", url: "/ready" });
                await expect.poll(async () => (await ready()).statusCode, WAIT).toBe(503);
            }

            const connection = openConnection(server);
            connection.write(
                textOf(
                    `GET /live?baseId=${crypto.randomUUID()}`,
                    ...WEBSOCKET,
                    "x-client-platform: ios",
                    "x-client-version: 1"
                )
            );

            await vi.waitUntil(connection.ended, { timeout: 10_000, interval: 20 });
            expect(connection.received()).toContain(`"error":"${error}"`);
        }
    );

    it("works on a connection that had another answer before", async () => {
        const server = await startServer();
        const { headers, baseId } = await player(server.app);
        const authorization = `authorization: ${headers.authorization}`;
        const connection = openConnection(server);
        connection.write(textOf("GET /accounts/me", authorization));
        await vi.waitUntil(() => connection.received().includes("}"), WAIT);

        connection.write(textOf(`GET /live?baseId=${baseId}`, ...WEBSOCKET, authorization));

        await vi.waitUntil(() => connection.received().includes('"type":"hello"'), WAIT);
        expect(connection.statuses()).toEqual([200, 101]);
    });

    it.each([
        ["an absolute URL", "http://localhost/live"],
        ["an absolute URL in capitals", "HTTPS://LOCALHOST:443/live"],
        ["escapes", "/l%69v%65"],
    ])("works with %s", async (_name, target) => {
        const server = await startServer();
        const { headers, baseId } = await player(server.app);
        const { ticket } = await issueTicket(server.app, headers);
        const connection = openConnection(server);

        connection.write(textOf(`GET ${target}?baseId=${baseId}&ticket=${ticket}`, ...WEBSOCKET));

        await vi.waitUntil(() => connection.received().includes('"type":"hello"'), WAIT);
        expect(connection.statuses()).toEqual([101]);
    });

    const without = (name: string) => WEBSOCKET.filter((header) => !header.startsWith(name));
    it.each([
        ["for no WebSocket", []],
        ["for another protocol besides", [...without("upgrade"), "upgrade: websocket, h2c"]],
        ["without a key", without("sec-websocket-key")],
        [
            "for an unknown version",
            [...without("sec-websocket-version"), "sec-websocket-version: 9"],
        ],
        ["for a broken subprotocol", [...WEBSOCKET, "sec-websocket-protocol: a, a"]],
        // No space of HTTP, though `trim` drops it.
        ["for an odd subprotocol", [...WEBSOCKET, "sec-websocket-protocol: a,\u00a0b"]],
    ])(
        "answers 426 to a connect that asks %s, whose ticket still works",
        async (_name, headers) => {
            const server = await startServer();
            const me = await player(server.app);
            const { ticket } = await issueTicket(server.app, me.headers);
            const connection = openConnection(server);

            connection.write(textOf(`GET /live?baseId=${me.baseId}&ticket=${ticket}`, ...headers));

            await vi.waitUntil(connection.ended, WAIT);
            expect(connection.received()).toMatch(/^HTTP\/1.1 426 [^]*upgrade: websocket\r\n/i);
            expect(connection.received()).toContain('"error":"WEBSOCKET_REQUIRED"');
            await (await connectLive(server, me.baseId, { ticket })).received(1);
        }
    );

    it("answers 426 to a connect behind a request that waits, whose ticket still works", async () => {
        const server = await startServer();
        const me = await player(server.app);
        const { ticket } = await issueTicket(server.app, me.headers);
        const holder = await database.$client.connect();
        await holder.query("begin; lock table sessions in access exclusive mode");
        const connection = openConnection(server);
        connection.write(
            textOf("GET /accounts/me", `authorization: ${me.headers.authorization}`) +
                textOf(`GET /live?baseId=${me.baseId}&ticket=${ticket}`, ...WEBSOCKET)
        );
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        await holder.query("rollback");
        holder.release();

        await vi.waitUntil(connection.ended, WAIT);
        expect(connection.statuses()).toEqual([200, 426]);
        expect(connection.received()).toContain('"error":"WEBSOCKET_REQUIRED"');
        await (await connectLive(server, me.baseId, { ticket })).received(1);
    });

    it.each([
        // It asks for nothing without "connection: upgrade", so the connection stays open.
        ["an upgrade header alone, with a request behind it", ["upgrade: h2c"], [401, 201]],
        // As `curl --http2 -d` does.
        ["HTTP/2", ["connection: Upgrade, HTTP2-Settings", "upgrade: h2c"], [201]],
    ])("answers as usual what asks for no WebSocket: %s", async (_name, headers, statuses) => {
        const server = await startServer();
        const account = JSON.stringify({ name: "poster" });
        const post = (...more: ReadonlyArray<string>) =>
            textOf(
                "POST /accounts",
                "content-type: application/json",
                `content-length: ${account.length}`,
                ...more
            ) + account;
        const connection = openConnection(server);
        connection.write(
            statuses.length === 2 ? textOf("GET /time", ...headers) + post() : post(...headers)
        );

        await vi.waitUntil(
            () => connection.statuses().length === statuses.length || connection.ended(),
            WAIT
        );
        expect(connection.statuses()).toEqual(statuses);
    });

    it("gives each of an account's two bases only its own messages", async () => {
        const server = await startServer();
        const relay = await startRelay();
        const me = await player(server.app);
        const opened = await server.app.inject({
            method: "POST",
            url: "/admin/worlds",
            headers: ADMIN,
        });
        const founded = await server.app.inject({
            method: "POST",
            url: "/bases",
            headers: me.headers,
            payload: { worldId: opened.json<{ id: string }>().id },
        });
        expect(founded.statusCode).toBe(201);
        const secondBaseId = founded.json<{ id: string }>().id;

        const first = await connectLive(server, me.baseId, me);
        const second = await connectLive(server, secondBaseId, me);
        await Promise.all([first.received(1), second.received(1)]);
        await relay.publish(baseTopic(me.baseId), doorbell(1));
        await relay.publish(inboxTopic(secondBaseId), doorbell(2));
        await relay.publish(baseTopic(secondBaseId), doorbell(3));

        expect((await first.received(2))[1]).toMatchObject({ cursor: 1 });
        expect((await second.received(3)).slice(1)).toMatchObject([{ cursor: 2 }, { cursor: 3 }]);
        // Whatever the first got from the second base's topics came before this.
        await relay.publish(baseTopic(me.baseId), doorbell(4));
        expect((await first.received(3))[2]).toMatchObject({ cursor: 4 });
        expect(second.messages).toHaveLength(3);
    });
});

describe("a ticket", () => {
    it("opens one socket, on any server, also when two connect with it at once", async () => {
        const [one, other] = [await startServer(), await startServer()];
        const me = await player(one.app);
        const { ticket } = await issueTicket(one.app, me.headers);
        expect(ticket).not.toContain(me.accessToken);
        const saved = await database.execute<{ hash: string }>("select hash from live_tickets");
        expect(saved.rows).toHaveLength(1);
        expect(saved.rows[0].hash).not.toBe(ticket);

        // Both wait for the ticket's row until the test lets go of it.
        const holder = await database.$client.connect();
        await holder.query("begin; select from live_tickets for update");
        const racing = [one, other].map((server) =>
            connectLive(server, me.baseId, { ticket }).then(
                (client) => client,
                (refusal: Refusal) => refusal
            )
        );
        await expectSessions(database, "wait_event_type = 'Lock'", 2);
        await holder.query("rollback");
        holder.release();
        const outcomes = await Promise.all(racing);

        const opened = outcomes.filter((outcome): outcome is Client => "socket" in outcome);
        expect(opened).toHaveLength(1);
        expect(outcomes.filter((outcome) => !("socket" in outcome))).toEqual([
            { status: 401, body: expect.objectContaining({ error: "UNAUTHORIZED" }) },
        ]);
        expect(await opened[0].received(1)).toMatchObject([{ type: "hello" }]);
        expect(await refusalOf(connectLive(other, me.baseId, { ticket }))).toMatchObject({
            status: 401,
        });
    });

    it("works for 30 seconds", async () => {
        const server = await startServer();
        const me = await player(server.app);
        const late = await issueTicket(server.app, me.headers);
        const inTime = await issueTicket(server.app, me.headers);

        aheadMs = 29_000;
        await connectLive(server, me.baseId, inTime);
        aheadMs = 30_001;
        expect(await refusalOf(connectLive(server, me.baseId, late))).toMatchObject({
            status: 401,
            body: { error: "UNAUTHORIZED" },
        });
    });

    it("is refused once its session has ended, and needs an access token itself", async () => {
        const server = await startServer();
        const me = await player(server.app);
        const { ticket } = await issueTicket(server.app, me.headers);
        const unauthorized = await server.app.inject({ method: "POST", url: "/live/ticket" });
        expect(unauthorized.statusCode).toBe(401);

        const logout = await server.app.inject({
            method: "POST",
            url: "/auth/logout",
            headers: me.headers,
        });
        expect(logout.statusCode).toBe(204);

        expect(await refusalOf(connectLive(server, me.baseId, { ticket }))).toEqual({
            status: 401,
            body: expect.objectContaining({ error: "SESSION_REVOKED", reason: "logout" }),
        });
    });

    it("never outlives its access token, and the socket closes when that expires", async () => {
        const server = await startServer({ accessTokenTtlSeconds: 10 });
        const me = await player(server.app);
        const issuedAt = Date.now() + aheadMs;
        const { ticket, expiresAt } = await issueTicket(server.app, me.headers);
        expect(new Date(expiresAt).getTime()).toBeLessThanOrEqual(issuedAt + 11_000);

        // Tokens expire in whole seconds, so four or five before: a busy machine opens both in time.
        aheadMs = 5_000;
        const viaTicket = await connectLive(server, me.baseId, { ticket });
        const viaHeader = await connectLive(server, me.baseId, me);

        const expired = { code: 4001, reason: "access token expired" };
        expect(await viaTicket.closed).toEqual(expired);
        expect(await viaHeader.closed).toEqual(expired);
    });

    it("is deleted by maintenance once it expired unused", async () => {
        const server = await startServer({ pruneMarginMs: 0 });
        const me = await player(server.app);
        await issueTicket(server.app, me.headers);
        const prune = async () =>
            (
                await server.app.inject({
                    method: "POST",
                    url: "/maintenance/prune",
                    headers: MAINTENANCE,
                })
            ).json<{ liveTickets: number }>().liveTickets;

        expect(await prune()).toBe(0);
        aheadMs = 31_000;
        expect(await prune()).toBe(1);
        expect(await database.$count(schema.liveTickets)).toBe(0);
    });

    it("never appears in the log in any spelling, and is spent whenever it is sent", async () => {
        const { server, url, headers, accessToken, baseId, ticketOf } = await startProcess();
        const tickets = await Promise.all(Array.from({ length: 9 }, () => ticketOf()));
        const [used, encoded, upper, first, second, withHeader, astray, one, two] = tickets;
        const status = async (path: string, sent: object = {}) =>
            (await fetch(`${url}${path}`, { headers: { ...sent } })).status;
        const refused = (path: string) => refusalOf(connectTo(`${toWebSocket(url)}${path}`));

        const client = await connectLive({ url: toWebSocket(url) }, baseId, { ticket: used });
        await client.received(1);
        // Refused, and each ticket is spent all the same, in whatever spelling it came.
        const badRequest = { status: 400, body: { error: "BAD_REQUEST" } };
        expect(await refused(`/live?baseId=nope&%74icket=${encoded}`)).toMatchObject(badRequest);
        expect(await refused(`/live?baseId=nope&TiCkEt=${upper}`)).toMatchObject(badRequest);
        expect(await refused(`/live?baseId=nope&ticket=${first}&ticket=${second}`)).toMatchObject(
            badRequest
        );
        expect(await refused(`/live?baseId=${baseId}&ticket=${one}&TICKET=${two}`)).toEqual({
            status: 400,
            body: { error: "TOO_MANY_TICKETS", message: "send one ticket" },
        });
        await connectLive({ url: toWebSocket(url) }, baseId, {
            accessToken,
            query: { ticket: withHeader },
        });
        expect(await status(`/nowhere?ti%63ket=${astray}`, headers)).toBe(404);
        await vi.waitUntil(() => server.output().includes("/nowhere?ti%63ket=[hidden]"), WAIT);

        for (const ticket of tickets) {
            expect(server.output()).not.toContain(ticket);
        }
        expect(server.output()).not.toContain(accessToken);
        expect(server.output()).toContain("/live?baseId=nope&%74icket=[hidden]");
        for (const ticket of [used, encoded, upper, first, second, withHeader, one, two]) {
            expect(
                await refusalOf(connectLive({ url: toWebSocket(url) }, baseId, { ticket }))
            ).toMatchObject({ status: 401 });
        }
    });
});

/** Small budgets on a clock that stands still, so that only the test gives room again. */
async function startLimited(authSecret = "test") {
    let now = new Date();
    const server = await startServer({
        authSecret,
        clock: { now: () => now },
        rateLimitWritesPerSecond: 1,
        rateLimitWritesBurst: 3,
        rateLimitReadsPerSecond: 1,
        rateLimitReadsBurst: 2,
    });

    return { server, later: () => (now = new Date(now.getTime() + 1000)) };
}

/** Uses up the reads of the address with connects whose ticket nobody issued. */
async function emptyAddress(server: Server, baseId: string) {
    for (const status of [401, 401, 429]) {
        const refusal = await refusalOf(connectLive(server, baseId, { ticket: "made-up" }));
        expect(refusal.status).toBe(status);
    }
}

describe("the budgets of an account", () => {
    it("count a ticket as a write, and a connect with the header as a read, but no socket", async () => {
        const { server } = await startLimited();
        // Founding the base was the first write.
        const { accessToken, headers, baseId } = await player(server.app);
        await issueTicket(server.app, headers);
        await issueTicket(server.app, headers);
        const third = await server.app.inject({ method: "POST", url: "/live/ticket", headers });
        expect([third.statusCode, third.json().error]).toEqual([429, "RATE_LIMITED"]);
        expect(await database.select().from(schema.liveTickets)).toHaveLength(2);

        const client = await connectLive(server, baseId, { accessToken });
        await connectLive(server, baseId, { accessToken });
        expect(await refusalOf(connectLive(server, baseId, { accessToken }))).toMatchObject({
            status: 429,
            body: { error: "RATE_LIMITED" },
        });
        // What the open sockets get counts nowhere.
        const relay = await startRelay();
        for (let cursor = 1; cursor <= 5; cursor += 1) {
            await relay.publish(baseTopic(baseId), doorbell(cursor));
        }
        await client.received(6);
    });

    it("count a connect with a ticket for its account, whatever others at its address send", async () => {
        const { server } = await startLimited();
        const { headers, baseId } = await player(server.app);
        const { ticket } = await issueTicket(server.app, headers);
        const { ticket: other } = await issueTicket(server.app, headers);
        await emptyAddress(server, baseId);

        // Changed anywhere, or cut short, it's a stranger's.
        const [payload, signature] = ticket.split(".");
        const swapped = `${other.split(".")[0]}.${signature}`;
        for (const changed of [swapped, payload, `${payload}.`, `${ticket}A`, `x${ticket}`]) {
            const refusal = await refusalOf(connectLive(server, baseId, { ticket: changed }));
            expect(refusal).toMatchObject({ status: 429, body: { error: "RATE_LIMITED" } });
        }
        // So are two genuine ones in one connect, which open nothing.
        const both = await refusalOf(
            connectLive(server, baseId, { ticket, query: { TICKET: other } })
        );
        expect(both).toMatchObject({ status: 429, body: { error: "RATE_LIMITED" } });
        await (await connectLive(server, baseId, { ticket })).received(1);
    });

    it("refuse a ticket over its account's own, and don't spend it", async () => {
        const { server, later } = await startLimited();
        const { accessToken, headers, baseId } = await player(server.app);
        const { ticket } = await issueTicket(server.app, headers);
        await connectLive(server, baseId, { accessToken });
        await connectLive(server, baseId, { accessToken });

        const over = await refusalOf(connectLive(server, baseId, { ticket }));
        expect(over).toMatchObject({ status: 429, body: { error: "RATE_LIMITED" } });

        later();
        await (await connectLive(server, baseId, { ticket })).received(1);
    });

    it("count an expired ticket apart, and one on another route not for its account", async () => {
        const { server, later } = await startLimited();
        const { accessToken, headers, baseId } = await player(server.app);
        const { ticket } = await issueTicket(server.app, headers);
        const time = async () =>
            (await server.app.inject({ url: `/time?ticket=${ticket}` })).statusCode;
        expect([await time(), await time(), await time()]).toEqual([401, 401, 429]);
        await connectLive(server, baseId, { accessToken });
        await connectLive(server, baseId, { accessToken });
        for (let second = 0; second < 30; second += 1) {
            later();
        }

        for (const status of [401, 401, 429]) {
            const refusal = await refusalOf(connectLive(server, baseId, { ticket }));
            expect(refusal.status).toBe(status);
        }
        await connectLive(server, baseId, { accessToken });
        await connectLive(server, baseId, { accessToken });
    });

    it("count a ticket this server didn't sign for its address, and it still opens a socket", async () => {
        const { server } = await startLimited();
        const { server: rotated } = await startLimited("rotated");
        const { headers, baseId } = await player(server.app);
        const { ticket } = await issueTicket(server.app, headers);
        // As a server of the version before made them: random bytes, without a signature.
        const old = randomBytes(32).toString("base64url");
        const hash = createHash("sha256").update(old).digest("hex");
        const [saved] = await database.select().from(schema.liveTickets);
        await database.insert(schema.liveTickets).values({ ...saved, hash });

        await (await connectLive(rotated, baseId, { ticket })).received(1);
        await (await connectLive(rotated, baseId, { ticket: old })).received(1);
        const third = await refusalOf(connectLive(rotated, baseId, { ticket: "made-up" }));
        expect(third.status).toBe(429);
    });
});

describe("sockets", () => {
    it("closes a session's oldest socket as replaced when it opens one past its limit", async () => {
        const server = await startServer({ live: { connectionsPerSession: 2 } });
        const me = await player(server.app);
        const sockets = [];
        for (let index = 0; index < 3; index++) {
            const client = await connectLive(server, me.baseId, me);
            await client.received(1);
            sockets.push(client);
        }

        expect(await sockets[0].closed).toEqual({ code: 4000, reason: "replaced" });
        expect(sockets[1].socket.readyState).toBe(WebSocket.OPEN);
        expect(sockets[2].socket.readyState).toBe(WebSocket.OPEN);
        // Another session has a limit of its own.
        const other = await player(server.app);
        await (await connectLive(server, other.baseId, other)).received(1);
        expect(sockets[1].socket.readyState).toBe(WebSocket.OPEN);
    });

    it("drops a socket that misses two pings, and keeps one that answers", async () => {
        const server = await startServer({ live: { pingIntervalMs: 50 } });
        const me = await player(server.app);
        const answering = await connectLive(server, me.baseId, me);
        const silent = await connectLive(server, me.baseId, me, { autoPong: false });

        expect((await silent.closed).code).toBe(1006);
        expect(silent.pings()).toBe(2);
        await vi.waitUntil(() => answering.pings() >= 6, WAIT);
        expect(answering.socket.readyState).toBe(WebSocket.OPEN);
    });

    it("closes a socket whose client sends anything", async () => {
        const server = await startServer();
        const me = await player(server.app);
        const talking = await connectLive(server, me.baseId, me);
        const shouting = await connectLive(server, me.baseId, me);
        await Promise.all([talking.received(1), shouting.received(1)]);

        talking.socket.send("hi");
        shouting.socket.send("x".repeat(2000));

        expect(await talking.closed).toEqual({ code: 1008, reason: "send nothing" });
        expect((await shouting.closed).code).toBe(1009);
    });

    it("drops a reader too slow for its messages", async () => {
        const server = await startServer();
        const relay = await startRelay();
        const me = await player(server.app);
        const slow = await connectLive(server, me.baseId, me);
        await slow.received(1);
        // Far more than the server keeps for it, and than the network holds meanwhile.
        const sent = 2000;
        const data = "x".repeat(6000);

        slow.socket.pause();
        for (let cursor = 1; cursor <= sent; cursor++) {
            await relay.publish(baseTopic(me.baseId), { type: "test.rang", cursor, data });
        }
        slow.socket.resume();

        expect((await slow.closed).code).toBe(1006);
        expect(slow.messages.length).toBeLessThan(sent);
    });

    it("ends a socket that opens while the server stops, which then exits with 0", async () => {
        const { server, url, baseId, ticketOf } = await startProcess();
        const ticket = await ticketOf();
        // The connect waits for its ticket until the server stops.
        const holder = await database.$client.connect();
        await holder.query("begin; select from live_tickets for update");
        const connecting = connectLive({ url: toWebSocket(url) }, baseId, { ticket });
        await expectSessions(database, "wait_event_type = 'Lock'", 1);

        server.child.kill("SIGTERM");
        await vi.waitUntil(() => server.output().includes("shutting down"), WAIT);
        await holder.query("rollback");
        holder.release();
        // It never answers the close, and would hold the server for 30 seconds.
        (await connecting).socket.pause();

        expect(await server.exited).toBe(0);
        expect(server.output()).not.toContain("shutdown took too long");
    });

    it("closes every socket with 'server restarting' when it stops, without waiting for them", async () => {
        const server = await startServer();
        const me = await player(server.app);
        const listening = await connectLive(server, me.baseId, me);
        const deaf = await connectLive(server, me.baseId, me);
        await Promise.all([listening.received(1), deaf.received(1)]);
        // It never answers the close, and would hold the server for 30 seconds.
        deaf.socket.pause();

        const started = performance.now();
        await server.app.close();

        expect(performance.now() - started).toBeLessThan(10_000);
        expect(await listening.closed).toEqual({ code: 1012, reason: "server restarting" });
        await expectSessions(database, RELAY_CONNECTION, 0);
    });
});

describe("a server whose pack is outdated", () => {
    it("closes its sockets with 'server restarting' and takes no other, and the new server does", async () => {
        const old = await startServer({ packActiveCheckMs: 20 });
        const { accessToken, headers, baseId } = await player(old.app);
        const { ticket } = await issueTicket(old.app, headers);
        const client = await connectLive(old, baseId, { accessToken });
        await client.received(1);

        const current = await startServer({ contentPackDir: await newPack() });

        expect(await client.closed).toEqual({ code: 1012, reason: "server restarting" });
        const issued = await old.app.inject({ method: "POST", url: "/live/ticket", headers });
        expect([issued.statusCode, issued.json().error]).toEqual([503, "PACK_OUTDATED"]);
        // Both ways in, and the ticket isn't spent: the new server takes it.
        for (const access of [{ accessToken }, { ticket }]) {
            expect(await refusalOf(connectLive(old, baseId, access))).toMatchObject({
                status: 503,
                body: { error: "PACK_OUTDATED" },
            });
        }
        const again = await connectLive(current, baseId, { ticket });
        expect(await again.received(1)).toMatchObject([{ type: "hello", base: { id: baseId } }]);
    });
});

describe("a server whose clock is wrong", () => {
    it("closes its sockets with 'server restarting', and takes new ones once it is right", async () => {
        const lines: Array<{ level: number; msg: string }> = [];
        const server = await startServer({
            packActiveCheckMs: 20,
            maxClockDifferenceMs: 2500,
            logger: serverLogger({ write: (line: string) => void lines.push(JSON.parse(line)) }),
        });
        const me = await player(server.app);
        const before = await connectLive(server, me.baseId, me);
        await before.received(1);
        const ready = async () =>
            (await server.app.inject({ method: "GET", url: "/ready" })).statusCode;

        // Twice: what a pause closes is made anew each time.
        let last = before;
        for (const wrongMs of [86_400_000, -86_400_000]) {
            aheadMs = wrongMs;
            expect(await last.closed).toEqual({ code: 1012, reason: "server restarting" });
            expect(await refusalOf(connectLive(server, me.baseId, me))).toMatchObject({
                status: 503,
                body: { error: "CLOCK_WRONG" },
            });
            await database.$client.query(`select pg_notify($1, '{"missed":true}')`, [LIVE_CHANNEL]);

            aheadMs = 0;
            await expect.poll(ready, WAIT).toBe(200);
            last = await connectLive(server, me.baseId, me);
            expect(await last.received(1)).toMatchObject([
                { type: "hello", base: { id: me.baseId } },
            ]);
        }

        // The new socket gets what comes, and follows its session.
        const relay = await startRelay();
        await relay.publish(baseTopic(me.baseId), doorbell(1));
        await vi.waitUntil(() => last.messages.some((one) => "cursor" in one), WAIT);
        const out = await server.app.inject({
            method: "POST",
            url: "/auth/sign-out-everywhere",
            headers: me.headers,
        });
        expect(out.statusCode).toBeLessThan(300);
        expect(await last.closed).toMatchObject({ code: 4002 });
        expect(before.messages.some((one) => "cursor" in one)).toBe(false);
        expect(lines.filter(({ level }) => level >= 40).map(({ msg }) => msg)).toEqual([
            expect.stringContaining("seconds ahead of the database's clock"),
            expect.stringContaining("seconds behind the database's clock"),
        ]);
    });
});

describe("the relay", () => {
    it("passes messages between two servers on one database", async () => {
        const [one, other] = [await startServer(), await startServer()];
        const relay = await startRelay();
        const me = await player(one.app);
        const clients = [
            await connectLive(one, me.baseId, me),
            await connectLive(other, me.baseId, me),
        ];
        await Promise.all(clients.map((client) => client.received(1)));
        await expectSessions(database, RELAY_CONNECTION, 3);

        await relay.publish(baseTopic(me.baseId), doorbell(1));

        for (const client of clients) {
            expect((await client.received(2))[1]).toMatchObject({ cursor: 1 });
        }
    });

    it("tells the sockets to re-read once it listens again after losing its connection", async () => {
        const server = await startServer();
        const me = await player(server.app);
        const client = await connectLive(server, me.baseId, me);
        await client.received(1);
        await expectSessions(database, RELAY_CONNECTION, 1);

        expect(await terminateSessions(database, RELAY_CONNECTION)).toBe(1);

        expect((await client.received(2))[1]).toEqual({ type: "resync" });
        const relay = await startRelay();
        await relay.publish(baseTopic(me.baseId), doorbell(1));
        expect((await client.received(3))[2]).toMatchObject({ cursor: 1 });
    });

    it("tells the sockets of every server to re-read when one drops messages", async () => {
        const server = await startServer();
        const me = await player(server.app);
        const client = await connectLive(server, me.baseId, me);
        await client.received(1);
        // Another server, whose queue fills: it drops most of these.
        const other = await startRelay();

        await Promise.all(
            Array.from({ length: 3000 }, (_, cursor) =>
                other.publish(inboxTopic(crypto.randomUUID()), doorbell(cursor))
            )
        );

        await vi.waitUntil(() => client.messages.length >= 2, WAIT);
        expect(client.messages[1]).toEqual({ type: "resync" });
    });

    it("sends a socket at most one resync every 3 seconds while another server is overloaded", async () => {
        const server = await startServer();
        const me = await player(server.app);
        const client = await connectLive(server, me.baseId, me);
        await client.received(1);
        const other = await startRelay();
        const resyncs = () => client.messages.filter(({ type }) => type === "resync").length;

        // Its queue overflows again and again, for 5 seconds.
        const started = performance.now();
        while (performance.now() - started < 5000) {
            await Promise.all(
                Array.from({ length: 1500 }, (_, cursor) =>
                    other.publish(inboxTopic(crypto.randomUUID()), doorbell(cursor))
                )
            );
        }
        await vi.waitUntil(() => resyncs() >= 1, WAIT);

        const elapsedMs = performance.now() - started;
        expect(resyncs()).toBeLessThanOrEqual(Math.floor(elapsedMs / 3000) + 1);
    });

    it("isn't there, and neither is the route, when live updates are off", async () => {
        const app = await createApp({ databaseUrl, contentPackDir, authSecret: "test" });
        onTestFinished(() => app.close());
        const me = await player(app);

        const ticket = await app.inject({
            method: "POST",
            url: "/live/ticket",
            headers: me.headers,
        });
        const socket = await app.inject({ url: `/live?baseId=${me.baseId}`, headers: me.headers });

        expect([ticket.statusCode, socket.statusCode]).toEqual([404, 404]);
        await expectSessions(database, RELAY_CONNECTION, 0);
    });
});
