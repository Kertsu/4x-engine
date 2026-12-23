import { randomBytes } from "node:crypto";
import { connect as connectSocket } from "node:net";
import { fileURLToPath } from "node:url";

import { createServices, DomainEventBus, type SessionsRevoked } from "@4x-engine/application";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack, type AppConfig } from "../src/app.js";
import { unbootedPack } from "./content-packs.js";
import { spawnServer } from "./server-process.js";
import { createApp, createAppAsSent, TEST_AUTH } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

const START = new Date("2026-01-01T00:00:00Z");

const HOUR_MS = 60 * 60 * 1000;

/** An hour after START. */
const IN_AN_HOUR = new Date(START.getTime() + HOUR_MS);

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "Ops Alice" };

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    now = START;
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/**
 * A bus that records each `account.sessions-revoked`, and holds the transaction of a ban open,
 * after it has revoked the sessions and before it commits, while `hold` has a gate in it.
 */
function holdingBus() {
    const bus = new DomainEventBus(() => {});
    const revoked: Array<SessionsRevoked> = [];
    let held: { reached: PromiseWithResolvers<void>; gate: PromiseWithResolvers<void> } | null =
        null;
    bus.listen("account.sessions-revoked", async ({ payload }) => {
        revoked.push(payload);
        const current = held;
        if (payload.reason === "ban" && current) {
            held = null;
            current.reached.resolve();
            await current.gate.promise;
        }
    });

    return {
        bus,
        revoked,
        /** Holds the next ban until `release` is called; `inside` resolves once it waits. */
        hold() {
            const current = {
                reached: Promise.withResolvers<void>(),
                gate: Promise.withResolvers<void>(),
            };
            held = current;
            return { inside: current.reached.promise, release: () => current.gate.resolve() };
        },
    };
}

/** A server on the test's database and clock, with the fake provider and the admin routes. */
async function startApp(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        clock: { now: () => now },
        identityFake: true,
        adminToken: "admin",
        maxSessionsPerAccount: 2,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

type Answer = Awaited<ReturnType<FastifyInstance["inject"]>>;

const signIn = (app: FastifyInstance, subject: string): Promise<Answer> =>
    app.inject({
        method: "POST",
        url: "/auth/sign-in",
        payload: { provider: "fake", credential: { subject } },
    });

/** A device signed in as the subject's account: the account, and its tokens and headers. */
async function device(app: FastifyInstance, subject: string) {
    const answer = await signIn(app, subject);
    expect([200, 201], answer.body).toContain(answer.statusCode);
    const { accountId, accessToken, refreshToken } = answer.json<Record<string, string>>();

    return {
        accountId,
        accessToken,
        refreshToken,
        headers: { authorization: `Bearer ${accessToken}` },
    };
}

const ban = (app: FastifyInstance, accountId: string, payload: object, headers: object = ADMIN) =>
    app.inject({ method: "POST", url: `/admin/accounts/${accountId}/ban`, headers, payload });

const lift = (app: FastifyInstance, accountId: string, headers: object = ADMIN) =>
    app.inject({ method: "DELETE", url: `/admin/accounts/${accountId}/ban`, headers });

const refresh = (app: FastifyInstance, refreshToken: string) =>
    app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });

const me = (app: FastifyInstance, headers: object) =>
    app.inject({ method: "GET", url: "/accounts/me", headers });

const link = (app: FastifyInstance, headers: object, subject: string) =>
    app.inject({
        method: "POST",
        url: "/auth/link",
        headers,
        payload: { provider: "guest", credential: subject },
    });

const lookUp = (app: FastifyInstance, accountId: string, headers: object = ADMIN) =>
    app.inject({ url: `/admin/accounts/${accountId}`, headers });

type PlanNode = {
    "Node Type": string;
    "Relation Name"?: string;
    "Index Name"?: string;
    Plans?: Array<PlanNode>;
};

function nodesOf(plan: PlanNode): Array<PlanNode> {
    return [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
}

/** Every later connection to the test's database gets the plan of each query as a notice. */
async function sendPlansAsNotices() {
    const name = new URL(databaseUrl).pathname.slice(1);
    await database.execute(`
        alter database ${name} set session_preload_libraries = 'auto_explain';
        alter database ${name} set auto_explain.log_min_duration = 0;
        alter database ${name} set auto_explain.log_level = 'notice';
        alter database ${name} set auto_explain.log_format = 'json';
    `);
}

/** A unit of work on a pool of its own, and the plans of the queries it runs. */
function recordPlans() {
    const recording = connectForTest(databaseUrl);
    const plans: Array<PlanNode> = [];
    recording.$client.on("connect", (client) =>
        client.on("notice", ({ message = "" }) => {
            if (message.startsWith("duration: ")) {
                plans.push(JSON.parse(message.slice(message.indexOf("{"))).Plan);
            }
        })
    );

    return { plans, unitOfWork: new PgUnitOfWork(recording) };
}

const listByRefunds = (app: FastifyInstance, query: string) =>
    app.inject({ url: `/admin/accounts${query}`, headers: ADMIN });

/** Accounts with these refund counts, created directly; returns their ids by count. */
async function insertAccounts(counts: Array<number>): Promise<Map<string, number>> {
    const { rows } = await database.execute<{ id: string; refundCount: number }>(`
        insert into accounts (id, created_at, refund_count)
        select gen_random_uuid(), '${START.toISOString()}', count
        from unnest(array[${counts.join(",")}]::int[]) as count
        returning id, refund_count as "refundCount"
    `);
    return new Map(rows.map(({ id, refundCount }) => [id, refundCount]));
}

/** Every page from the first, `between` running after each. */
async function readAll(app: FastifyInstance, query: string, between = async () => {}) {
    const pages: Array<Array<{ id: string; refundCount: number }>> = [];
    let after: string | null = null;
    do {
        const answer = await listByRefunds(
            app,
            `${query}${after ? `&after=${encodeURIComponent(after)}` : ""}`
        );
        expect(answer.statusCode).toBe(200);
        const page = answer.json<{ accounts: Array<{ id: string; refundCount: number }> }>();
        pages.push(page.accounts);
        after = answer.json().next;
        await between();
    } while (after);
    return pages;
}

async function banRows(accountId: string) {
    const rows = await database.select().from(schema.accountBans);
    return rows.filter((row) => row.accountId === accountId);
}

/** What a banned player gets on sign-in and refresh: the code, when it ends and why. */
const banned = (until: Date | null, reasonCode: string) => ({
    error: "ACCOUNT_BANNED",
    message: "the account is banned",
    until: until?.toISOString() ?? null,
    reasonCode,
});

/** A device secret as a client makes one: 32 random bytes in base64url. */
const newGuestSecret = () => randomBytes(32).toString("base64url");

const revokedByBan = { error: "SESSION_REVOKED", reason: "ban" };

describe("a ban", () => {
    it("ends every session at once, with one event, and keeps the account out", async () => {
        const recorder = holdingBus();
        const app = await startApp({ domainEvents: recorder.bus });
        const phone = await device(app, "player");
        const tablet = await device(app, "player");

        const answer = await ban(app, phone.accountId, {
            until: IN_AN_HOUR.toISOString(),
            reasonCode: "cheating",
            note: "spoofed GPS, ticket 4711",
        });

        expect(answer.statusCode).toBe(201);
        expect(answer.json()).toEqual({
            id: expect.any(String),
            from: START.toISOString(),
            until: IN_AN_HOUR.toISOString(),
            reasonCode: "cheating",
            note: "spoofed GPS, ticket 4711",
            actor: "Ops Alice",
            liftedAt: null,
        });
        for (const { headers } of [phone, tablet]) {
            expect((await me(app, headers)).json()).toMatchObject(revokedByBan);
        }
        expect(recorder.revoked).toEqual([
            {
                accountId: phone.accountId,
                sessionIds: expect.arrayContaining([expect.any(String), expect.any(String)]),
                reason: "ban",
            },
        ]);
        expect(recorder.revoked[0].sessionIds).toHaveLength(2);

        for (const answered of [
            await signIn(app, "player"),
            await refresh(app, phone.refreshToken),
        ]) {
            expect(answered.statusCode).toBe(403);
            expect(answered.json()).toEqual(banned(IN_AN_HOUR, "cheating"));
        }
    });

    it("without until is for good", async () => {
        const app = await startApp();
        const player = await device(app, "player");

        const answer = await ban(app, player.accountId, { reasonCode: "fraud" });

        expect(answer.json()).toMatchObject({ until: null, note: null });
        now = new Date(START.getTime() + 10 * 365 * 24 * HOUR_MS);
        expect((await signIn(app, "player")).json()).toEqual(banned(null, "fraud"));
    });

    it("ends by itself at until, and the account signs in again", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        await ban(app, player.accountId, { until: IN_AN_HOUR.toISOString(), reasonCode: "spam" });

        now = new Date(IN_AN_HOUR.getTime() - 1);
        const before = await signIn(app, "player");
        now = IN_AN_HOUR;
        const after = await signIn(app, "player");

        expect(before.statusCode).toBe(403);
        expect(after.statusCode).toBe(200);
        // Its sessions stay ended: the old refresh token is refused as revoked, not banned.
        expect((await refresh(app, player.refreshToken)).json()).toMatchObject(revokedByBan);
        expect((await banRows(player.accountId))[0].liftedAt).toBeNull();
    });

    it("ending before now, or now, is refused and saves nothing", async () => {
        const app = await startApp();
        const player = await device(app, "player");

        for (const until of [new Date(START.getTime() - 1), START]) {
            const answer = await ban(app, player.accountId, {
                until: until.toISOString(),
                reasonCode: "spam",
            });
            expect(answer.statusCode).toBe(400);
            expect(answer.json()).toMatchObject({ error: "BAN_ENDS_IN_PAST" });
        }
        expect(await banRows(player.accountId)).toEqual([]);
        expect((await me(app, player.headers)).statusCode).toBe(200);
    });

    it("sent twice changes nothing the second time", async () => {
        const recorder = holdingBus();
        const app = await startApp({ domainEvents: recorder.bus });
        const player = await device(app, "player");
        const request = { until: IN_AN_HOUR.toISOString(), reasonCode: "spam", note: "x" };

        const first = await ban(app, player.accountId, request);
        now = new Date(START.getTime() + 1000);
        const second = await ban(app, player.accountId, request);

        expect(first.statusCode).toBe(201);
        expect(second.statusCode).toBe(200);
        expect(second.json()).toEqual(first.json());
        expect(await banRows(player.accountId)).toHaveLength(1);
        expect(recorder.revoked).toHaveLength(1);
    });

    it("while another is active replaces it, and the history shows both", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const first = await ban(app, player.accountId, {
            until: IN_AN_HOUR.toISOString(),
            reasonCode: "spam",
        });

        now = new Date(START.getTime() + 1000);
        const second = await ban(app, player.accountId, { reasonCode: "cheating" });

        expect(second.statusCode).toBe(201);
        const rows = await banRows(player.accountId);
        expect(rows.map(({ id, liftedAt, until }) => ({ id, liftedAt, until }))).toEqual(
            expect.arrayContaining([
                { id: first.json().id, liftedAt: now, until: IN_AN_HOUR },
                { id: second.json().id, liftedAt: null, until: null },
            ])
        );
        now = IN_AN_HOUR;
        expect((await signIn(app, "player")).json()).toEqual(banned(null, "cheating"));
    });

    it("of an account that doesn't exist is not found, and a malformed id a bad request", async () => {
        const app = await startApp();

        const unknown = await ban(app, crypto.randomUUID(), { reasonCode: "spam" });
        const malformed = await ban(app, "not-an-id", { reasonCode: "spam" });
        const unknownLift = await lift(app, crypto.randomUUID());

        expect(unknown.statusCode).toBe(404);
        expect(unknown.json()).toMatchObject({ error: "NOT_FOUND" });
        expect(malformed.statusCode).toBe(400);
        expect(malformed.json()).toMatchObject({ error: "BAD_REQUEST" });
        expect(unknownLift.statusCode).toBe(404);
    });

    it("needs a reason code, and takes no human text in it", async () => {
        const app = await startApp();
        const player = await device(app, "player");

        for (const payload of [{}, { reasonCode: "" }, { reasonCode: "Cheated a lot" }]) {
            expect((await ban(app, player.accountId, payload)).statusCode).toBe(400);
        }
        expect(await banRows(player.accountId)).toEqual([]);
    });
});

describe("what the banned player learns", () => {
    it("is never the note or the operator, and a stranger learns nothing", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        await ban(app, player.accountId, { reasonCode: "spam", note: "secret note" });

        const answers = [
            await signIn(app, "player"),
            await refresh(app, player.refreshToken),
            await me(app, player.headers),
        ];
        for (const answer of answers) {
            expect(answer.body).not.toContain("secret note");
            expect(answer.body).not.toContain("Ops Alice");
        }

        // Without the secret: a made-up refresh token of the session, a wrong credential.
        const sessionId = player.refreshToken.split(".")[0];
        const forged = await refresh(app, `${sessionId}.${"A".repeat(43)}`);
        const wrong = await app.inject({
            method: "POST",
            url: "/auth/sign-in",
            payload: { provider: "guest", credential: "A".repeat(43) },
        });
        expect(forged.json()).toMatchObject({ error: "INVALID_REFRESH_TOKEN" });
        expect(wrong.json()).toMatchObject({ error: "INVALID_CREDENTIAL" });
    });

    it("comes after the address's limit, an unknown provider and a wrong credential", async () => {
        const app = await startApp();
        const secret = newGuestSecret();
        const player = await device(app, "player");
        expect((await link(app, player.headers, secret)).statusCode).toBe(200);
        await ban(app, player.accountId, { reasonCode: "spam" });
        const limited = await createAppAsSent({
            databaseUrl,
            contentPackDir,
            authSecret: "test",
            clock: { now: () => now },
            identityFake: true,
            authRequestsPerMinutePerIp: 4,
        });
        onTestFinished(() => limited.close());
        const signInWith = (provider: string, credential: unknown) =>
            limited.inject({
                method: "POST",
                url: "/auth/sign-in",
                payload: { provider, credential },
            });

        expect((await signInWith("nobody", secret)).json()).toMatchObject({
            error: "UNKNOWN_IDENTITY_PROVIDER",
        });
        expect((await signInWith("guest", "A".repeat(43))).json()).toMatchObject({
            error: "INVALID_CREDENTIAL",
        });
        expect((await signInWith("guest", secret)).json()).toMatchObject({
            error: "ACCOUNT_BANNED",
        });
        expect((await signInWith("fake", { subject: "player" })).statusCode).toBe(403);
        expect((await signInWith("fake", { subject: "player" })).json()).toMatchObject({
            error: "RATE_LIMITED",
        });
    });

    it("uses up no place for new accounts", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        await ban(app, player.accountId, { reasonCode: "spam" });
        const limited = await createAppAsSent({
            databaseUrl,
            contentPackDir,
            authSecret: "test",
            clock: { now: () => now },
            identityFake: true,
            authNewAccountsPerHourPerIp: 1,
        });
        onTestFinished(() => limited.close());

        expect((await signIn(limited, "player")).statusCode).toBe(403);
        expect((await signIn(limited, "player")).statusCode).toBe(403);
        expect((await signIn(limited, "newcomer")).statusCode).toBe(201);
        expect((await signIn(limited, "another")).json()).toMatchObject({
            error: "RATE_LIMITED",
        });
        expect((await signIn(limited, "player")).json()).toMatchObject({
            error: "ACCOUNT_BANNED",
        });
    });

    it("on a refresh sent again within 30 seconds is the ban, not a pair", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        expect((await refresh(app, player.refreshToken)).statusCode).toBe(200);
        await ban(app, player.accountId, { reasonCode: "spam" });

        now = new Date(START.getTime() + 5000);
        const retry = await refresh(app, player.refreshToken);

        expect(retry.statusCode).toBe(403);
        expect(retry.json()).toEqual(banned(null, "spam"));
    });

    it("once lifted, a sign-in works, and the old sessions stay ended", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        await ban(app, player.accountId, { reasonCode: "spam" });

        now = new Date(START.getTime() + 1000);
        expect((await lift(app, player.accountId)).statusCode).toBe(204);

        expect((await signIn(app, "player")).statusCode).toBe(200);
        expect((await refresh(app, player.refreshToken)).json()).toMatchObject(revokedByBan);
        expect((await banRows(player.accountId))[0].liftedAt).toEqual(now);
    });
});

describe("lifting", () => {
    it("twice changes nothing the second time", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        await ban(app, player.accountId, { reasonCode: "spam" });
        now = new Date(START.getTime() + 1000);
        await lift(app, player.accountId);

        now = new Date(START.getTime() + 2000);
        const again = await lift(app, player.accountId);

        expect(again.statusCode).toBe(204);
        expect((await banRows(player.accountId))[0].liftedAt).toEqual(
            new Date(START.getTime() + 1000)
        );
    });

    it("a ban that ran out leaves it as it ended", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        await ban(app, player.accountId, { until: IN_AN_HOUR.toISOString(), reasonCode: "spam" });

        now = new Date(IN_AN_HOUR.getTime() + 1000);
        expect((await lift(app, player.accountId)).statusCode).toBe(204);

        expect((await banRows(player.accountId))[0]).toMatchObject({
            until: IN_AN_HOUR,
            liftedAt: null,
        });
    });
});

describe("the admin routes", () => {
    it("need the admin token, then the operator's name", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const payload = { reasonCode: "spam" };
        const tooLong = "x".repeat(101);

        const answers = {
            noToken: await ban(app, player.accountId, payload, { "x-admin-actor": "Ops Alice" }),
            wrongToken: await ban(app, player.accountId, payload, {
                authorization: "Bearer nope",
            }),
            noActor: await ban(app, player.accountId, payload, { authorization: "Bearer admin" }),
            blank: await ban(app, player.accountId, payload, { ...ADMIN, "x-admin-actor": "  " }),
            tooLong: await ban(app, player.accountId, payload, {
                ...ADMIN,
                "x-admin-actor": tooLong,
            }),
            liftNoActor: await lift(app, player.accountId, { authorization: "Bearer admin" }),
        };

        expect(answers.noToken.statusCode).toBe(401);
        expect(answers.wrongToken.statusCode).toBe(401);
        for (const answer of [
            answers.noActor,
            answers.blank,
            answers.tooLong,
            answers.liftNoActor,
        ]) {
            expect(answer.statusCode).toBe(400);
            expect(answer.json()).toMatchObject({ error: "ADMIN_ACTOR_REQUIRED" });
        }
        expect(await banRows(player.accountId)).toEqual([]);
    });

    it("refuse the operator's name sent twice over a real connection", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const url = new URL(await app.listen({ port: 0, host: "127.0.0.1" }));
        const body = JSON.stringify({ reasonCode: "spam" });

        // Node joins a header sent twice into one value; inject can't send it that way.
        const answer = await new Promise<string>((resolve, reject) => {
            const socket = connectSocket(Number(url.port), url.hostname, () =>
                socket.write(
                    [
                        `POST /admin/accounts/${player.accountId}/ban HTTP/1.1`,
                        `Host: ${url.host}`,
                        "Authorization: Bearer admin",
                        "X-Admin-Actor: Alice",
                        "X-Admin-Actor: Mallory",
                        "Content-Type: application/json",
                        `Content-Length: ${Buffer.byteLength(body)}`,
                        "Connection: close",
                        "",
                        body,
                    ].join("\r\n")
                )
            );
            let received = "";
            socket.on("data", (chunk: Buffer) => (received += chunk.toString()));
            socket.on("end", () => resolve(received));
            socket.on("error", reject);
        });

        expect(answer).toMatch(/^HTTP\/1\.1 400 /);
        expect(answer).toContain("ADMIN_ACTOR_REQUIRED");
        expect(await banRows(player.accountId)).toEqual([]);
    });

    it("record the operator's name trimmed, up to 100 characters", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const name = `${"x".repeat(99)}é`;

        const answer = await ban(
            app,
            player.accountId,
            { reasonCode: "spam" },
            { ...ADMIN, "x-admin-actor": `  ${name} ` }
        );

        expect(answer.statusCode).toBe(201);
        expect((await banRows(player.accountId))[0].actor).toBe(name);
    });
});

describe("the account's bases", () => {
    it("in two worlds stay as they are, can't be played, and others see nothing", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const neighbour = await device(app, "neighbour");
        const opened = await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
        const worlds = await database.select({ id: schema.worlds.id }).from(schema.worlds);
        expect(opened.statusCode).toBe(201);
        const baseIds: Array<string> = [];
        for (const { id: worldId } of worlds) {
            const founded = await app.inject({
                method: "POST",
                url: "/bases",
                headers: player.headers,
                payload: { worldId },
            });
            expect(founded.statusCode).toBe(201);
            baseIds.push(founded.json().id);
        }
        const seenByNeighbour = async () =>
            Promise.all([
                ...baseIds.map(async (baseId) => {
                    const answer = await app.inject({
                        url: `/bases/${baseId}/profile`,
                        headers: neighbour.headers,
                    });
                    return answer.body;
                }),
                ...worlds.map(async ({ id }) => {
                    const answer = await app.inject({
                        url: `/map?worldId=${id}`,
                        headers: neighbour.headers,
                    });
                    return answer.body;
                }),
            ]);
        const basesOfPlayer = async () =>
            (await database.select().from(schema.bases)).filter(
                (base) => base.accountId === player.accountId
            );
        const basesBefore = await basesOfPlayer();
        const seenBefore = await seenByNeighbour();

        await ban(app, player.accountId, { reasonCode: "spam" });

        expect(await basesOfPlayer()).toEqual(basesBefore);
        expect(await seenByNeighbour()).toEqual(seenBefore);
        for (const baseId of baseIds) {
            const answer = await app.inject({ url: `/bases/${baseId}`, headers: player.headers });
            expect(answer.json()).toMatchObject(revokedByBan);
        }
    });
});

describe("looking an account up", () => {
    it("shows its bases, identities, sessions, bans and refunds", async () => {
        const app = await startApp();
        const secret = newGuestSecret();
        const phone = await device(app, "player");
        expect((await link(app, phone.headers, secret)).statusCode).toBe(200);
        const opened = await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
        const founded = await app.inject({
            method: "POST",
            url: "/bases",
            headers: phone.headers,
            payload: { worldId: opened.json().id },
        });
        await database.execute(
            `update accounts set refund_count = 3 where id = '${phone.accountId}'`
        );
        const first = await ban(app, phone.accountId, {
            until: IN_AN_HOUR.toISOString(),
            reasonCode: "spam",
        });
        now = new Date(START.getTime() + 1000);
        const second = await ban(app, phone.accountId, { reasonCode: "cheating", note: "x" });

        const answer = await lookUp(app, phone.accountId);

        expect(answer.statusCode).toBe(200);
        expect(answer.json()).toEqual({
            id: phone.accountId,
            createdAt: START.toISOString(),
            refundCount: 3,
            deletion: null,
            ban: second.json(),
            bases: [
                {
                    id: founded.json().id,
                    name: expect.any(String),
                    world: { id: opened.json().id, number: 2, name: opened.json().name },
                },
            ],
            identities: [
                { provider: "fake", linkedAt: START.toISOString() },
                { provider: "guest", linkedAt: START.toISOString() },
            ],
            sessions: [
                {
                    id: phone.refreshToken.split(".")[0],
                    deviceLabel: null,
                    createdAt: START.toISOString(),
                    lastRefreshedAt: START.toISOString(),
                    revokedAt: START.toISOString(),
                    revokeReason: "ban",
                },
            ],
            bans: [second.json(), { ...first.json(), liftedAt: now.toISOString() }],
        });
    });

    it("shows nothing that signs in: no subject, secret or hash", async () => {
        const app = await startApp();
        const secret = newGuestSecret();
        const phone = await device(app, "player-subject");
        await link(app, phone.headers, secret);
        await refresh(app, phone.refreshToken);
        const kept = await database.execute<{ value: string }>(`
            select subject as value from account_identities
            union all select refresh_token_hash from sessions
            union all select retry_token_hash from sessions where retry_token_hash is not null
            union all select token_hash from spent_refresh_tokens
        `);

        const body = (await lookUp(app, phone.accountId)).body;

        expect(kept.rows.length).toBeGreaterThanOrEqual(5);
        for (const hidden of [secret, phone.refreshToken, ...kept.rows.map(({ value }) => value)]) {
            expect(body).not.toContain(hidden);
        }
        expect(body).not.toContain(phone.refreshToken.split(".")[1]);
    });

    it("of an unknown account is not found, of a malformed id a bad request", async () => {
        const app = await startApp();

        expect((await lookUp(app, crypto.randomUUID())).statusCode).toBe(404);
        expect((await lookUp(app, "nope")).json()).toMatchObject({ error: "BAD_REQUEST" });
    });

    it("needs the admin token and the operator's name", async () => {
        const app = await startApp();
        const player = await device(app, "player");

        const noToken = await lookUp(app, player.accountId, { "x-admin-actor": "Ops Alice" });
        const noActor = await lookUp(app, player.accountId, { authorization: "Bearer admin" });

        expect(noToken.statusCode).toBe(401);
        expect(noActor.json()).toMatchObject({ error: "ADMIN_ACTOR_REQUIRED" });
    });
});

describe("the refund list", () => {
    it("pages most refunds first, 50 a page, across equal counts", async () => {
        const app = await startApp();
        const accounts = await insertAccounts([
            ...Array<number>(5).fill(5),
            ...Array<number>(100).fill(3),
            ...Array<number>(25).fill(1),
            ...Array<number>(10).fill(0),
        ]);

        const pages = await readAll(app, "?minRefunds=1");
        const fromThree = await readAll(app, "?minRefunds=3");

        expect(pages.map((page) => page.length)).toEqual([50, 50, 30]);
        const listed = pages.flat();
        expect(new Set(listed.map(({ id }) => id)).size).toBe(130);
        expect(listed.map(({ refundCount }) => refundCount)).toEqual(
            listed.map(({ refundCount }) => refundCount).toSorted((a, b) => b - a)
        );
        for (const { id, refundCount } of listed) {
            expect(accounts.get(id)).toBe(refundCount);
        }
        expect(fromThree.flat()).toHaveLength(105);
        expect(fromThree.flat()).toEqual(listed.slice(0, 105));
    });

    it("lists no account twice while counts grow, and every one whose count stays", async () => {
        const app = await startApp();
        const accounts = await insertAccounts(Array<number>(120).fill(2));
        const changed = new Set<string>();

        // After each page, one account just read and one not read yet get a refund more.
        const pages = await readAll(app, "?minRefunds=1", async () => {
            const { rows } = await database.execute<{ id: string }>(`
                update accounts set refund_count = refund_count + 1
                where id in (
                    (select id from accounts where refund_count = 2 order by id desc limit 1),
                    (select id from accounts where refund_count = 2 order by id limit 1))
                returning id
            `);
            for (const { id } of rows) {
                changed.add(id);
            }
        });

        const listed = pages.flat().map(({ id }) => id);
        expect(new Set(listed).size).toBe(listed.length);
        const unchanged = [...accounts.keys()].filter((id) => !changed.has(id));
        expect(listed).toEqual(expect.arrayContaining(unchanged));
    });

    it("refuses a count or a cursor that isn't one", async () => {
        const app = await startApp();

        for (const query of [
            "?minRefunds=0",
            "?minRefunds=-1",
            "?minRefunds=1.5",
            "?after=3",
            "?after=x/" + crypto.randomUUID(),
            "?after=3/nope",
        ]) {
            const answer = await listByRefunds(app, query);
            expect(answer.statusCode, query).toBe(400);
        }
        expect((await listByRefunds(app, "")).json()).toEqual({ accounts: [], next: null });
    });

    it("reads only the refunded accounts' index, with many accounts", async () => {
        await startApp();
        await database.execute(`
            insert into accounts (id, created_at, refund_count)
            select gen_random_uuid(), now(), case when i % 100 = 0 then i % 7 + 1 else 0 end
            from generate_series(1, 20000) i;
            analyze accounts;
        `);
        await sendPlansAsNotices();
        const { plans, unitOfWork } = recordPlans();
        const services = createServices({
            pack: loadContentPack(contentPackDir),
            packIdentity: unbootedPack,
            clock: { now: () => now },
            random: cryptoRandom,
            unitOfWork,
            domainEvents: new DomainEventBus(() => {}),
            auth: TEST_AUTH,
        });

        const first = await services.accountAdmin.listByRefunds(2, null);
        await services.accountAdmin.listByRefunds(2, first.next);

        expect(first.next).not.toBeNull();
        const nodes = plans
            .flatMap(nodesOf)
            .filter(
                (node) => node["Relation Name"] !== undefined || node["Index Name"] !== undefined
            );
        const reads = nodes.filter(({ "Relation Name": table }) => table === "accounts");
        expect(reads).toHaveLength(2);
        for (const node of reads) {
            expect(node["Node Type"]).toBe("Index Scan");
            expect(node["Index Name"]).toBe("accounts_refund_count_idx");
        }
        expect(plans.flatMap(nodesOf).map((node) => node["Node Type"])).not.toContain("Sort");
    });
});

describe("at the same moment on two servers", () => {
    it("a sign-in that got the account first ends with the ban, its session too", async () => {
        const recorder = holdingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const phone = await device(other, "player");

        // The sign-in has locked the account and waits to read its bans; the ban waits for it.
        const [signedIn, banning] = await database.transaction(async (transaction) => {
            await transaction.execute("lock table account_bans in access exclusive mode");
            const signingIn = signIn(other, "player");
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            const answer = ban(one, phone.accountId, { reasonCode: "spam" });
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            return [signingIn, answer];
        });

        const tablet = await signedIn;
        expect(tablet.statusCode).toBe(200);
        expect((await banning).statusCode).toBe(201);
        const tabletHeaders = { authorization: `Bearer ${tablet.json().accessToken}` };
        expect((await me(other, tabletHeaders)).json()).toMatchObject(revokedByBan);
        expect((await refresh(other, tablet.json().refreshToken)).statusCode).toBe(403);
        expect(recorder.revoked).toEqual([
            expect.objectContaining({ reason: "ban", sessionIds: expect.any(Array) }),
        ]);
        expect(recorder.revoked[0].sessionIds).toHaveLength(2);
    });

    it("a server whose clock is behind refuses the ban's sign-ins at once", async () => {
        const app = await startApp();
        const behind = await startApp({ clock: { now: () => new Date(now.getTime() - 5000) } });
        const player = await device(app, "player");

        await ban(app, player.accountId, { reasonCode: "spam" });
        const signedIn = await signIn(behind, "player");
        const refreshed = await refresh(behind, player.refreshToken);
        const lifted = await lift(behind, player.accountId);

        expect(signedIn.json()).toEqual(banned(null, "spam"));
        expect(refreshed.json()).toEqual(banned(null, "spam"));
        expect(lifted.statusCode).toBe(204);
        // Lifted on the clock behind, it still ends after it started.
        expect((await banRows(player.accountId))[0].liftedAt).toEqual(START);
    });

    it("a sign-in that comes while the ban commits waits, and is refused", async () => {
        const recorder = holdingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const phone = await device(other, "player");
        const held = recorder.hold();

        const banning = ban(one, phone.accountId, { reasonCode: "spam" });
        await held.inside;
        const signingIn = signIn(other, "player");
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        expect((await banning).statusCode).toBe(201);
        expect((await signingIn).json()).toEqual(banned(null, "spam"));
        expect((await me(other, phone.headers)).json()).toMatchObject(revokedByBan);
    });

    it("a refresh that got the session first gives a pair the ban then ends", async () => {
        const recorder = holdingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const phone = await device(other, "player");

        // The refresh has renewed the session's row and waits to keep the spent token.
        const [refreshed, banning] = await database.transaction(async (transaction) => {
            await transaction.execute("lock table spent_refresh_tokens in share mode");
            const refreshing = refresh(other, phone.refreshToken);
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            const answer = ban(one, phone.accountId, { reasonCode: "spam" });
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            return [refreshing, answer];
        });

        const pair = (await refreshed).json<{ accessToken: string; refreshToken: string }>();
        expect((await refreshed).statusCode).toBe(200);
        expect((await banning).statusCode).toBe(201);
        const headers = { authorization: `Bearer ${pair.accessToken}` };
        expect((await me(other, headers)).json()).toMatchObject(revokedByBan);
        expect((await refresh(other, pair.refreshToken)).json()).toEqual(banned(null, "spam"));
        // Sent again within 30 seconds, the first token gets no pair either.
        expect((await refresh(other, phone.refreshToken)).json()).toEqual(banned(null, "spam"));
    });

    it("a refresh that comes while the ban commits waits, and is refused", async () => {
        const recorder = holdingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const phone = await device(other, "player");
        const held = recorder.hold();

        const banning = ban(one, phone.accountId, { reasonCode: "spam" });
        await held.inside;
        const refreshing = refresh(other, phone.refreshToken);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        expect((await banning).statusCode).toBe(201);
        expect((await refreshing).json()).toEqual(banned(null, "spam"));
    });

    it("a link that waits for the ban is refused, and links nothing", async () => {
        const recorder = holdingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const phone = await device(other, "player");
        const held = recorder.hold();

        const banning = ban(one, phone.accountId, { reasonCode: "spam" });
        await held.inside;
        const linking = link(other, phone.headers, newGuestSecret());
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        expect((await banning).statusCode).toBe(201);
        expect((await linking).json()).toMatchObject(revokedByBan);
        const identities = await database.select().from(schema.accountIdentities);
        expect(identities.filter((row) => row.accountId === phone.accountId)).toHaveLength(1);
    });

    it("a push device that waits for the ban is refused, and takes no other's token", async () => {
        const recorder = holdingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const phone = await device(other, "player");
        const friend = await device(other, "friend");
        const register = (headers: object) =>
            other.inject({
                method: "PUT",
                url: "/accounts/me/devices/phone",
                headers,
                payload: { platform: "ios", token: "shared-token" },
            });
        expect((await register(friend.headers)).statusCode).toBe(200);
        const held = recorder.hold();

        const banning = ban(one, phone.accountId, { reasonCode: "spam" });
        await held.inside;
        const registering = register(phone.headers);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        expect((await banning).statusCode).toBe(201);
        expect((await registering).json()).toMatchObject(revokedByBan);
        expect(await database.select().from(schema.notificationDevices)).toMatchObject([
            { accountId: friend.accountId },
        ]);
    });

    it("two bans at once give one, and publish one event", async () => {
        const recorder = holdingBus();
        const [one, other] = [
            await startApp({ domainEvents: recorder.bus }),
            await startApp({ domainEvents: recorder.bus }),
        ];
        const phone = await device(other, "player");
        const held = recorder.hold();

        const first = ban(one, phone.accountId, { reasonCode: "spam" });
        await held.inside;
        const second = ban(other, phone.accountId, { reasonCode: "spam" });
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        expect([(await first).statusCode, (await second).statusCode]).toEqual([201, 200]);
        expect(await banRows(phone.accountId)).toHaveLength(1);
        expect(recorder.revoked).toHaveLength(1);
    });
});

describe("the server's log", () => {
    it("never shows the note or the operator's name", async () => {
        const server = spawnServer(databaseUrl, { IDENTITY_FAKE: "true", ADMIN_TOKEN: "admin" });
        const url = await server.listening();
        const post = (path: string, body: object, headers: Record<string, string> = {}) =>
            fetch(`${url}${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body: JSON.stringify(body),
            });
        const { accountId } = await (
            await post("/auth/sign-in", { provider: "fake", credential: { subject: "player" } })
        ).json();

        await post(
            `/admin/accounts/${accountId}/ban`,
            { reasonCode: "spam", note: "hidden-note-text" },
            { authorization: "Bearer admin", "x-admin-actor": "hidden-operator" }
        );
        await post("/auth/sign-in", { provider: "fake", credential: { subject: "player" } });

        await vi.waitUntil(() => (server.output().match(/request completed/g) ?? []).length >= 3);
        expect(server.output()).not.toContain("hidden-note-text");
        expect(server.output()).not.toContain("hidden-operator");
    });
});
