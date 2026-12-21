import { fileURLToPath } from "node:url";

import {
    baseTopic,
    DomainEventBus,
    sessionsTopic,
    SESSIONS_ENDED,
    listenForSessionEnds,
    LivePublisher,
    SESSION_ENDS_PER_MESSAGE,
} from "@4x-engine/application";
import type { LiveEnvelope, LiveMessage, LiveRelay, SessionRevokeReason } from "@4x-engine/core";
import {
    encodeLiveMessage,
    MAX_LIVE_PAYLOAD_BYTES,
    PgLiveRelay,
    PgUnitOfWork,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket, type RawData } from "ws";

import type { AppConfig } from "../src/app.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "Ops" };

/** Longer than any test, so that no pings are sent. */
const NO_PINGS_MS = 600_000;

/** The close of a socket whose session ended, for each reason. */
const ended = (reason: string) => ({ code: 4002, reason });

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
/** The test's own way in. */
let database: ReturnType<typeof connectForTest>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

type Server = { app: FastifyInstance; url: string };

/** A listening server with live updates on the test's database, or on `url`. */
async function startServer(config: Partial<AppConfig> = {}): Promise<Server> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        identityFake: true,
        adminToken: "admin",
        maintenanceToken: "maintenance",
        maxSessionsPerAccount: 3,
        ...config,
        live: { pingIntervalMs: NO_PINGS_MS, relayRetryMs: 20 },
    });
    onTestFinished(() => app.close());
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;

    return { app, url: `ws://127.0.0.1:${port}` };
}

/** Another server's relay on the test's database, for publishing and listening as one would. */
async function startRelay(): Promise<PgLiveRelay> {
    const relay = new PgLiveRelay(databaseUrl, { timeoutMs: 10_000, onProblem: () => {} });
    onTestFinished(() => relay.close());
    await relay.start();

    return relay;
}

type Device = {
    accountId: string;
    sessionId: string;
    accessToken: string;
    headers: { authorization: string };
};

/** A device signed in as the subject's account: a new session of it. */
async function device(app: FastifyInstance, subject: string): Promise<Device> {
    const answer = await app.inject({
        method: "POST",
        url: "/auth/sign-in",
        payload: { provider: "fake", credential: { subject } },
    });
    expect([200, 201], answer.body).toContain(answer.statusCode);
    const { accountId, accessToken } = answer.json<Record<string, string>>();
    const { sessionId } = JSON.parse(
        Buffer.from(accessToken.split(".")[0], "base64url").toString("utf8")
    );

    return {
        accountId,
        sessionId,
        accessToken,
        headers: { authorization: `Bearer ${accessToken}` },
    };
}

/** Founds a base of the device's account, and returns its id. */
async function found(app: FastifyInstance, { headers }: Device): Promise<string> {
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode, founded.body).toBe(201);

    return founded.json<{ id: string }>().id;
}

const post = (app: FastifyInstance, url: string, headers: object, payload?: object) =>
    app.inject({ method: "POST", url, headers, payload });

/** An open socket and everything it got. */
type Client = {
    socket: WebSocket;
    messages: Array<{ type?: string }>;
    /** The close code and reason, once it has closed; null until then. */
    closed: () => { code: number; reason: string } | null;
    /** Waits until it has `count` messages. */
    received: (count: number) => Promise<void>;
};

/** Opens the live socket for `baseId`. Resolves once it is open, and rejects when refused. */
function connectLive(
    server: Pick<Server, "url">,
    baseId: string,
    access: { accessToken: string } | { ticket: string }
): Promise<Client> {
    const query = new URLSearchParams({ baseId });
    const headers: Record<string, string> = {};
    if ("ticket" in access) {
        query.set("ticket", access.ticket);
    } else {
        headers.authorization = `Bearer ${access.accessToken}`;
    }
    const socket = new WebSocket(`${server.url}/live?${query}`, { headers });
    onTestFinished(() => socket.terminate());
    const messages: Client["messages"] = [];
    let closed: { code: number; reason: string } | null = null;
    socket.on("message", (data) => messages.push(JSON.parse(textOf(data))));
    socket.on("close", (code, reason) => (closed = { code, reason: String(reason) }));

    return new Promise((resolve, reject) => {
        socket.on("open", () =>
            resolve({
                socket,
                messages,
                closed: () => closed,
                received: async (count) => {
                    await vi.waitUntil(() => messages.length >= count, WAIT);
                },
            })
        );
        socket.on("unexpected-response", (_request, response) =>
            reject(new Error(`refused with ${response.statusCode}`))
        );
        socket.on("error", reject);
    });
}

/** A message as text, whichever way `ws` hands it over. */
function textOf(data: RawData): string {
    return Array.isArray(data) ? Buffer.concat(data).toString() : Buffer.from(data).toString();
}

/** Waits until the socket has closed, and returns its code and reason. */
async function closeOf(client: Client) {
    await vi.waitUntil(() => client.closed() !== null, WAIT);
    return client.closed();
}

/**
 * Expects the sockets to be open, after everything published before has reached them: each gets
 * a doorbell that `relay` sends to its base now, after any message sent before.
 */
async function expectOpen(relay: PgLiveRelay, baseId: string, ...clients: Array<Client>) {
    const cursor = Date.now();
    await relay.publish(baseTopic(baseId), { type: "test.rang", cursor });
    for (const client of clients) {
        await vi.waitUntil(
            () =>
                client.messages.some((message) => "cursor" in message && message.cursor === cursor),
            WAIT
        );
        expect(client.closed()).toBeNull();
    }
}

/** Every message of `topic` that `relay` passes on. */
function listen(relay: PgLiveRelay, topic: string): Array<LiveEnvelope> {
    const received: Array<LiveEnvelope> = [];
    relay.subscribe(topic, (envelope) => received.push(envelope));

    return received;
}

describe("a socket whose session ends", () => {
    it("closes on another server after a logout, and the account's other sessions stay open", async () => {
        const [one, other] = [await startServer(), await startServer()];
        const relay = await startRelay();
        const [phone, tablet] = [await device(one.app, "player"), await device(one.app, "player")];
        const baseId = await found(one.app, phone);
        const clients = [
            await connectLive(one, baseId, phone),
            await connectLive(one, baseId, tablet),
        ];
        await Promise.all(clients.map((client) => client.received(1)));

        expect((await post(other.app, "/auth/logout", phone.headers)).statusCode).toBe(204);

        expect(await closeOf(clients[0])).toEqual(ended("logout"));
        await expectOpen(relay, baseId, clients[1]);
    });

    it.each([
        [
            "ban",
            (app: FastifyInstance, { accountId }: Device) =>
                post(app, `/admin/accounts/${accountId}/ban`, ADMIN, { reasonCode: "fraud" }),
        ],
        [
            "deletion",
            (app: FastifyInstance, { headers }: Device) =>
                post(app, "/accounts/me/deletion", headers),
        ],
    ])("closes every socket of the account on another server after a %s", async (reason, end) => {
        const [one, other] = [await startServer(), await startServer()];
        const relay = await startRelay();
        const [phone, tablet] = [await device(one.app, "player"), await device(one.app, "player")];
        const stranger = await device(one.app, "stranger");
        const [baseId, strangerBaseId] = [
            await found(one.app, phone),
            await found(one.app, stranger),
        ];
        const clients = [
            await connectLive(one, baseId, phone),
            await connectLive(one, baseId, tablet),
        ];
        const strangers = await connectLive(one, strangerBaseId, stranger);
        await Promise.all([...clients, strangers].map((client) => client.received(1)));

        const answer = await end(other.app, phone);
        expect([200, 201, 204], answer.body).toContain(answer.statusCode);

        for (const client of clients) {
            expect(await closeOf(client)).toEqual(ended(reason));
        }
        await expectOpen(relay, strangerBaseId, strangers);
    });

    it("tells why after signing in on another device, with a limit of one", async () => {
        const one = await startServer({ maxSessionsPerAccount: 1 });
        const other = await startServer({ maxSessionsPerAccount: 1 });
        const relay = await startRelay();
        const phone = await device(one.app, "player");
        const baseId = await found(one.app, phone);
        const client = await connectLive(one, baseId, phone);
        await client.received(1);

        const tablet = await device(other.app, "player");

        expect(await closeOf(client)).toEqual(ended("signed-in-elsewhere"));
        const next = await connectLive(other, baseId, tablet);
        await next.received(1);
        await expectOpen(relay, baseId, next);
    });

    it("closes when maintenance carries out the account's deletion", async () => {
        const one = await startServer({ accountDeletionGraceDays: 0 });
        const phone = await device(one.app, "player");
        const baseId = await found(one.app, phone);
        const asked = await connectLive(one, baseId, phone);
        await asked.received(1);
        expect((await post(one.app, "/accounts/me/deletion", phone.headers)).statusCode).toBe(201);
        expect(await closeOf(asked)).toEqual(ended("deletion"));
        // Signed in after the deletion was asked for: only carrying it out ends this session.
        const tablet = await device(one.app, "player");
        const client = await connectLive(one, baseId, tablet);
        await client.received(1);

        // Its maintenance loop carries it out, with the background work's own services.
        await startServer({ accountDeletionGraceDays: 0, pruneIntervalMs: 50 });

        expect(await closeOf(client)).toEqual(ended("deletion"));
    });

    it("leaves open a session that starts after signing out everywhere, however late the message", async () => {
        const one = await startServer();
        const relay = await startRelay();
        const phone = await device(one.app, "player");
        const baseId = await found(one.app, phone);
        const old = await connectLive(one, baseId, phone);
        await old.received(1);
        const sent = listen(relay, sessionsTopic(phone.accountId));

        expect((await post(one.app, "/auth/sign-out-everywhere", phone.headers)).statusCode).toBe(
            204
        );
        expect(await closeOf(old)).toEqual(ended("sign-out-everywhere"));
        const tablet = await device(one.app, "player");
        const client = await connectLive(one, baseId, tablet);
        await client.received(1);
        // The message once more, as if it came only now.
        await vi.waitUntil(() => sent.length === 1, WAIT);
        await relay.publish(sent[0].topic, sent[0]);

        await expectOpen(relay, baseId, client);
        expect(sent[0]).toEqual({
            topic: sessionsTopic(phone.accountId),
            type: SESSIONS_ENDED,
            cursor: 0,
            data: { sessionIds: [phone.sessionId], reason: "sign-out-everywhere" },
        });
    });

    it("stays open when the revocation rolls back", async () => {
        const domainEvents = new DomainEventBus(() => {});
        const one = await startServer();
        const other = await startServer({ domainEvents });
        let failing = true;
        // After the listener of live updates, which the server registered.
        domainEvents.listen("account.sessions-revoked", () => {
            if (failing) {
                throw new Error("told to fail");
            }
        });
        const relay = await startRelay();
        const [phone, tablet] = [await device(one.app, "player"), await device(one.app, "player")];
        const baseId = await found(one.app, phone);
        const clients = [
            await connectLive(one, baseId, phone),
            await connectLive(one, baseId, tablet),
        ];
        await Promise.all(clients.map((client) => client.received(1)));

        expect((await post(other.app, "/auth/logout", phone.headers)).statusCode).toBe(500);
        failing = false;
        expect((await post(other.app, "/auth/logout", tablet.headers)).statusCode).toBe(204);

        // Published after the one that rolled back would have been.
        expect(await closeOf(clients[1])).toEqual(ended("logout"));
        await expectOpen(relay, baseId, clients[0]);
    });
});

describe("a socket that connects while its session ends", () => {
    it.each(["header", "ticket"])(
        "closes, on another server, when the session ended after it was checked (%s)",
        async (way) => {
            // The connect waits for the table lock longer than the test takes.
            const one = await startServer({ databaseLimits: { lockMs: 60_000 } });
            const other = await startServer();
            const phone = await device(one.app, "player");
            const baseId = await found(one.app, phone);
            const access =
                way === "ticket"
                    ? {
                          ticket: (await post(one.app, "/live/ticket", phone.headers)).json<{
                              ticket: string;
                          }>().ticket,
                      }
                    : phone;

            let connecting: Promise<Client> | undefined;
            await database.transaction(async (transaction) => {
                // Holds the connect after its session was checked, at the read of its base.
                await transaction.execute("lock table bases in access exclusive mode");
                connecting = connectLive(one, baseId, access);
                await expectSessions(
                    database,
                    `wait_event_type = 'Lock' and query like '%from "bases"%'`,
                    1
                );
                expect((await post(other.app, "/auth/logout", phone.headers)).statusCode).toBe(204);
            });
            const client = await connecting!;

            expect(await closeOf(client)).toEqual(ended("logout"));
            expect(client.messages).toEqual([]);
        }
    );
});

/** What a revocation of these sessions sends to the relay once it has committed. */
async function publishedFor(
    accountId: string,
    sessionIds: ReadonlyArray<string> | "all",
    reason: SessionRevokeReason
) {
    const published: Array<{ topic: string; message: LiveMessage }> = [];
    const relay: LiveRelay = {
        publish: async (topic, message) => void published.push({ topic, message }),
        subscribe: () => () => {},
        onMissed: () => () => {},
    };
    const bus = new DomainEventBus((error) => expect.fail(String(error)));
    listenForSessionEnds(bus, new LivePublisher(relay));

    await bus.run(new PgUnitOfWork(database), async (_repositories, domainEvents) =>
        domainEvents.publish("account.sessions-revoked", { accountId, sessionIds, reason })
    );
    await bus.idle();

    return published;
}

describe("the message of ended sessions", () => {
    it("names at most 100 sessions, so that it keeps its data on the relay", async () => {
        const accountId = crypto.randomUUID();
        const ids = Array.from({ length: 2 * SESSION_ENDS_PER_MESSAGE + 1 }, () =>
            crypto.randomUUID()
        );

        const published = await publishedFor(accountId, ids, "sign-out-everywhere");

        expect(published.map(({ message }) => message.data)).toEqual([
            { sessionIds: ids.slice(0, 100), reason: "sign-out-everywhere" },
            { sessionIds: ids.slice(100, 200), reason: "sign-out-everywhere" },
            { sessionIds: ids.slice(200), reason: "sign-out-everywhere" },
        ]);
        for (const { topic, message } of published) {
            expect(topic).toBe(sessionsTopic(accountId));
            expect(message.type).toBe(SESSIONS_ENDED);
            const payload = encodeLiveMessage(topic, message) ?? "";
            expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(MAX_LIVE_PAYLOAD_BYTES);
            expect(JSON.parse(payload)).toHaveProperty("data", message.data);
        }
    });

    it("isn't sent for `all`, which no revocation sends", async () => {
        expect(await publishedFor(crypto.randomUUID(), "all", "ban")).toEqual([]);
    });
});
