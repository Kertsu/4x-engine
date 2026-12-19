import { createHash, createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";

import { buildApi } from "@4x-engine/api";
import { createServices, DomainEventBus, type AuthSettings } from "@4x-engine/application";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack, type AppConfig } from "../src/app.js";
import { createAccount, type TestAccount } from "./accounts.js";
import { unbootedPack } from "./content-packs.js";
import { createApp, TEST_AUTH, withActionKeys, TEST_API } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

/** A whole second, so an access token expires exactly its lifetime later. */
const START = new Date("2026-01-01T00:00:00Z");

const DAY_MS = 24 * 60 * 60 * 1000;

const daysAfterStart = (days: number) => new Date(START.getTime() + days * DAY_MS);

/** The lifetimes of production, which these tests use. */
const ACCESS_TOKEN_TTL_SECONDS = 900;
const REFRESH_TOKEN_TTL_DAYS = 60;

/** The work lock of every unit of work (see advisory-locks.ts in persistence). */
const WORK_LOCK = 4_000_000_001;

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

/** A server on the test's database and clock, with the lifetimes of production. */
async function startApp(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        clock: { now: () => now },
        accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
        refreshTokenTtlDays: REFRESH_TOKEN_TTL_DAYS,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

/** A request that only needs to know who sends it: reading the time touches no table. */
const whoAmI = (app: FastifyInstance, accessToken: string) =>
    app.inject({
        method: "GET",
        url: "/time",
        headers: { authorization: `Bearer ${accessToken}` },
    });

/** The answer of a request with this token to a route that reads the caller's data. */
const listBases = (app: FastifyInstance, accessToken: string) =>
    app.inject({
        method: "GET",
        url: "/accounts/me/bases",
        headers: { authorization: `Bearer ${accessToken}` },
    });

/** Signs `payload` as the server does, under `kind` and `secret`, the way a forger would try. */
function signed(payload: string, { kind = "access-token-v1", secret = "test" } = {}): string {
    const encoded = Buffer.from(payload).toString("base64url");
    const signature = createHmac("sha256", secret).update(`${kind}.${encoded}`).digest("base64url");

    return `${encoded}.${signature}`;
}

const payloadOf = (accessToken: string) =>
    JSON.parse(Buffer.from(accessToken.split(".")[0], "base64url").toString("utf8"));

describe("a new account", () => {
    it("gets a session and tokens that work", async () => {
        const app = await startApp();

        const answer = await app.inject({
            method: "POST",
            url: "/accounts",
            payload: { deviceLabel: "  Pixel 8  " },
        });

        expect(answer.statusCode).toBe(201);
        const { accountId, accessToken, refreshToken } = answer.json();
        expect(Object.keys(answer.json()).toSorted()).toEqual([
            "accessToken",
            "accountId",
            "refreshToken",
        ]);
        expect((await listBases(app, accessToken)).statusCode).toBe(200);
        expect(await database.select().from(schema.sessions)).toEqual([
            {
                id: payloadOf(accessToken).sessionId,
                accountId,
                createdAt: START,
                lastRefreshedAt: START,
                refreshTokenHash: expect.stringMatching(/^[0-9a-f]{64}$/),
                retryTokenHash: null,
                retryTokenUsedAt: null,
                revokedAt: null,
                revokeReason: null,
                deviceLabel: "Pixel 8",
            },
        ]);
        expect(refreshToken.startsWith(`${payloadOf(accessToken).sessionId}.`)).toBe(true);
    });

    it("reads its own id and when it was created", async () => {
        const app = await startApp();
        const { accountId, headers } = await createAccount(app);
        now = new Date(START.getTime() + 60_000);

        const answer = await app.inject({ method: "GET", url: "/accounts/me", headers });

        expect(answer.statusCode).toBe(200);
        // An account of POST /accounts has no identity: it signs in with no credential.
        expect(answer.json()).toEqual({
            id: accountId,
            createdAt: START.toISOString(),
            identities: [],
            deletesAt: null,
        });
        expect((await app.inject({ method: "GET", url: "/accounts/me" })).statusCode).toBe(401);
    });

    it.each([
        ["control characters", "Pixel\u00008"],
        ["only spaces", "   "],
        ["65 characters", "x".repeat(65)],
    ])("is refused with a device label of %s, and nothing is saved", async (_name, label) => {
        const app = await startApp();

        const answer = await app.inject({
            method: "POST",
            url: "/accounts",
            payload: { deviceLabel: label },
        });

        expect(answer.statusCode).toBe(400);
        expect((await database.execute("select id from accounts")).rows).toEqual([]);
    });

    it.each([
        ["a valid one", {}],
        ["an invalid one", { deviceLabel: 5 }],
        ["a list", []],
        ["none", undefined],
    ])(
        "is refused without DEV_AUTH whatever the body, %s, and nothing is saved",
        async (_case, payload) => {
            const app = await startApp({ devAuth: false });

            const answer = await app.inject({ method: "POST", url: "/accounts", payload });

            expect(answer.statusCode).toBe(403);
            expect(answer.json()).toEqual({ error: "DEV_AUTH_OFF", message: expect.any(String) });
            expect((await database.execute("select id from accounts")).rows).toEqual([]);
            expect((await database.execute("select id from sessions")).rows).toEqual([]);
            expect((await database.execute("select id from analytics_events")).rows).toEqual([]);
        }
    );
});

describe("an access token", () => {
    it("works until it expires, and not from then on", async () => {
        const app = await startApp();
        const { accessToken } = await createAccount(app);
        expect(payloadOf(accessToken).exp).toBe(START.getTime() / 1000 + ACCESS_TOKEN_TTL_SECONDS);

        now = new Date(START.getTime() + ACCESS_TOKEN_TTL_SECONDS * 1000 - 1);
        expect((await listBases(app, accessToken)).statusCode).toBe(200);

        for (const seconds of [ACCESS_TOKEN_TTL_SECONDS, ACCESS_TOKEN_TTL_SECONDS + 3600]) {
            now = new Date(START.getTime() + seconds * 1000);
            const answer = await listBases(app, accessToken);
            expect(answer.statusCode).toBe(401);
            expect(answer.json()).toMatchObject({ error: "ACCESS_TOKEN_EXPIRED" });
        }
    });

    it("works on another server with the same secret, and not with another", async () => {
        const app = await startApp();
        const { accessToken } = await createAccount(app);

        expect((await listBases(await startApp(), accessToken)).statusCode).toBe(200);
        const other = await listBases(await startApp({ authSecret: "other" }), accessToken);
        expect(other.statusCode).toBe(401);
        expect(other.json()).toMatchObject({ error: "UNAUTHORIZED" });
    });

    it("stops working when its session is gone", async () => {
        const app = await startApp();
        const { accessToken } = await createAccount(app);

        await database.execute("delete from sessions");

        expect((await listBases(app, accessToken)).json()).toMatchObject({ error: "UNAUTHORIZED" });
    });

    describe("is refused, never with a 500,", () => {
        let app: FastifyInstance;
        let player: TestAccount;
        let payload: string;
        let signature: string;

        beforeEach(async () => {
            app = await startApp();
            player = await createAccount(app);
            [payload, signature] = player.accessToken.split(".");
        });

        const forgeries: Array<[string, () => string]> = [
            ["with no token", () => ""],
            [
                "with a changed payload",
                () => {
                    const claims = payloadOf(player.accessToken);
                    const changed = { ...claims, accountId: crypto.randomUUID() };
                    return `${Buffer.from(JSON.stringify(changed)).toString("base64url")}.${signature}`;
                },
            ],
            [
                "with a later expiry",
                () => {
                    const claims = payloadOf(player.accessToken);
                    const changed = { ...claims, exp: claims.exp + 3600 };
                    return `${Buffer.from(JSON.stringify(changed)).toString("base64url")}.${signature}`;
                },
            ],
            [
                "with a changed signature",
                () => `${payload}.${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`,
            ],
            [
                "signed with another secret",
                () => signed(Buffer.from(payload, "base64url").toString(), { secret: "other" }),
            ],
            [
                "signed as another kind of token",
                () =>
                    signed(Buffer.from(payload, "base64url").toString(), {
                        kind: "live-ticket-v1",
                    }),
            ],
            [
                "without its kind",
                () => {
                    const bare = createHmac("sha256", "test").update(payload).digest("base64url");
                    return `${payload}.${bare}`;
                },
            ],
            [
                "with the signature in base64 with padding",
                () => `${payload}.${Buffer.from(signature, "base64url").toString("base64")}`,
            ],
            [
                "with the signature as hex",
                () => `${payload}.${Buffer.from(signature, "base64url").toString("hex")}`,
            ],
            ["cut short", () => player.accessToken.slice(0, -10)],
            ["without its signature", () => payload],
            ["with a part too many", () => `${player.accessToken}.${signature}`],
            ["of 10,000 characters", () => `${payload}.${"A".repeat(10_000)}`],
            ["as the refresh token", () => player.refreshToken],
            [
                "signed, without exp",
                () => signed(JSON.stringify({ ...payloadOf(player.accessToken), exp: undefined })),
            ],
            [
                "signed, with exp as text",
                () =>
                    signed(JSON.stringify({ ...payloadOf(player.accessToken), exp: "9999999999" })),
            ],
            [
                "signed, with exp past what a number holds",
                () => signed(JSON.stringify({ ...payloadOf(player.accessToken), exp: 1e300 })),
            ],
            [
                "signed, with exp past what a date holds",
                () => signed(JSON.stringify({ ...payloadOf(player.accessToken), exp: 9e12 })),
            ],
            [
                "signed, with an account id that isn't one",
                () =>
                    signed(
                        JSON.stringify({ ...payloadOf(player.accessToken), accountId: "x' or 1=1" })
                    ),
            ],
            ["signed, but not JSON", () => signed("not json")],
        ];

        it.each(forgeries)("%s", async (_name, forge) => {
            const answer = await listBases(app, forge());

            expect(answer.statusCode).toBe(401);
            expect(answer.json()).toEqual({ error: "UNAUTHORIZED", message: "UNAUTHORIZED" });
        });

        it("without the Bearer prefix", async () => {
            const answer = await app.inject({
                method: "GET",
                url: "/accounts/me/bases",
                headers: { authorization: player.accessToken },
            });

            expect(answer.json()).toMatchObject({ error: "UNAUTHORIZED" });
        });
    });
});

/**
 * The services of a server of the test's own, on the test's clock and database, through a
 * connection pool of its own.
 */
function startServices(auth: Partial<AuthSettings> = {}) {
    return createServices({
        pack: loadContentPack(contentPackDir),
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(connectForTest(databaseUrl)),
        domainEvents: new DomainEventBus(() => {}),
        auth: {
            secret: TEST_AUTH.secret,
            devAuth: TEST_AUTH.devAuth,
            accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
            refreshTokenTtlDays: REFRESH_TOKEN_TTL_DAYS,
            ...auth,
        },
    });
}

/** A server of the test's own, whose authenticator counts its checks. */
function startCountingServer() {
    const services = startServices();
    const verify = vi.spyOn(services.authenticator, "verify");
    const app = withActionKeys(buildApi(services, TEST_API));
    onTestFinished(() => app.close());

    return { app, verify };
}

/**
 * Another session of the account, as signing in on another device starts one. By default on a
 * server that lets an account have 3, so the account's other sessions stay.
 */
async function startSession(accountId: string, auth: Partial<AuthSettings> = {}) {
    const services = startServices({ maxSessionsPerAccount: 3, ...auth });
    const { accessToken, refreshToken } = await services.sessions.start(accountId);

    return { accessToken, refreshToken, headers: { authorization: `Bearer ${accessToken}` } };
}

const post = (app: FastifyInstance, url: string, headers: object) =>
    app.inject({ method: "POST", url, headers });

/** Why each of these sessions was revoked, in the same order: null for one that wasn't. */
async function reasonsOf(...accessTokens: Array<string>) {
    const reasons = new Map(
        (await database.select().from(schema.sessions)).map((row) => [row.id, row.revokeReason])
    );
    return accessTokens.map((accessToken) => reasons.get(payloadOf(accessToken).sessionId));
}

describe("logging out", () => {
    it("ends the caller's session at once, and no other", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const otherDevice = await startSession(player.accountId);

        const answer = await post(app, "/auth/logout", player.headers);

        expect(answer.statusCode).toBe(204);
        for (const send of [
            () => listBases(app, player.accessToken),
            () => app.inject({ method: "POST", url: "/bases", headers: player.headers }),
        ]) {
            const refused = await send();
            expect(refused.statusCode).toBe(401);
            expect(refused.json()).toEqual({
                error: "SESSION_REVOKED",
                reason: "logout",
                message: expect.any(String),
            });
        }
        expect((await listBases(app, otherDevice.accessToken)).statusCode).toBe(200);
    });

    it("sent again, as when its answer was lost, changes nothing", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        await post(app, "/auth/logout", player.headers);
        const before = await database.execute("select revoked_at::text from sessions");
        now = new Date(now.getTime() + 60_000);

        const again = await post(app, "/auth/logout", player.headers);

        expect(again.statusCode).toBe(401);
        expect(again.json()).toMatchObject({ error: "SESSION_REVOKED", reason: "logout" });
        expect((await database.execute("select revoked_at::text from sessions")).rows).toEqual(
            before.rows
        );
    });
});

describe("signing out everywhere", () => {
    it("ends every session of the account at once, its own too, and no other account's", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const otherDevice = await startSession(player.accountId);
        const stranger = await createAccount(app);

        const answer = await post(app, "/auth/sign-out-everywhere", otherDevice.headers);

        expect(answer.statusCode).toBe(204);
        for (const { accessToken } of [player, otherDevice]) {
            expect((await listBases(app, accessToken)).json()).toMatchObject({
                error: "SESSION_REVOKED",
                reason: "sign-out-everywhere",
            });
        }
        expect((await listBases(app, stranger.accessToken)).statusCode).toBe(200);
        expect(
            await reasonsOf(player.accessToken, otherDevice.accessToken, stranger.accessToken)
        ).toEqual(["sign-out-everywhere", "sign-out-everywhere", null]);
    });

    it("leaves a session that was revoked before with its first reason", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const otherDevice = await startSession(player.accountId);
        await post(app, "/auth/logout", player.headers);

        await post(app, "/auth/sign-out-everywhere", otherDevice.headers);

        expect(await reasonsOf(player.accessToken, otherDevice.accessToken)).toEqual([
            "logout",
            "sign-out-everywhere",
        ]);
    });
});

const refresh = (app: FastifyInstance, refreshToken: unknown) =>
    app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });

/** The row of the session that this access token belongs to. */
async function sessionOf(accessToken: string) {
    const rows = await database.select().from(schema.sessions);
    return rows.find(({ id }) => id === payloadOf(accessToken).sessionId)!;
}

/**
 * Holds the lock of the session's row while `start` sends requests, until `waiting` of them wait
 * for it, then lets go. Returns their answers.
 */
async function behindSessionLock<Answer>(
    accessToken: string,
    waiting: number,
    start: () => Promise<Array<Promise<Answer>>>
): Promise<Array<Answer>> {
    const { sessionId } = payloadOf(accessToken);
    const answers = await database.transaction(async (transaction) => {
        await transaction.execute(`select id from sessions where id = '${sessionId}' for update`);
        const started = await start();
        await expectSessions(database, "wait_event_type = 'Lock'", waiting);
        return started;
    });

    return Promise.all(answers);
}

/** How long a spent refresh token may be sent again (REFRESH_RETRY_SECONDS). */
const RETRY_SECONDS = 30;

/** `now` that many seconds on. */
const later = (seconds: number) => new Date(now.getTime() + seconds * 1000);

/** The hash the database keeps of a refresh token. */
const hashOf = (refreshToken: string) =>
    createHash("sha256").update(refreshToken.split(".")[1]).digest("hex");

/** The hash of the session's current refresh token. */
const currentHash = async (accessToken: string) => (await sessionOf(accessToken)).refreshTokenHash;

/** A secret as long as a refresh token's, that nobody issued. */
const anySecret = () =>
    Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

describe("refreshing", () => {
    it("gives new tokens that work, and spends the old refresh token", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        now = daysAfterStart(1);

        const answer = await refresh(app, player.refreshToken);

        expect(answer.statusCode).toBe(200);
        const renewed = answer.json();
        expect(Object.keys(renewed).toSorted()).toEqual(["accessToken", "refreshToken"]);
        expect(renewed.refreshToken).not.toBe(player.refreshToken);
        expect(payloadOf(renewed.accessToken)).toMatchObject({
            accountId: player.accountId,
            sessionId: payloadOf(player.accessToken).sessionId,
            exp: now.getTime() / 1000 + ACCESS_TOKEN_TTL_SECONDS,
        });
        expect((await listBases(app, renewed.accessToken)).statusCode).toBe(200);
        expect(await sessionOf(renewed.accessToken)).toMatchObject({
            createdAt: START,
            lastRefreshedAt: now,
            revokedAt: null,
        });
        expect((await refresh(app, renewed.refreshToken)).statusCode).toBe(200);
    });

    it("again with a spent token, past the 30 seconds for a retry, ends the session", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const lost = (await refresh(app, player.refreshToken)).json();
        now = later(RETRY_SECONDS);

        const again = await refresh(app, player.refreshToken);

        expect(again.statusCode).toBe(401);
        expect(again.json()).toMatchObject({ error: "SESSION_REVOKED", reason: "refresh-reuse" });
        for (const answer of [
            await listBases(app, lost.accessToken),
            await listBases(app, player.accessToken),
            await refresh(app, lost.refreshToken),
            await refresh(app, player.refreshToken),
        ]) {
            expect(answer.json()).toMatchObject({
                error: "SESSION_REVOKED",
                reason: "refresh-reuse",
            });
        }
    });

    describe("never ends a session for a token that wasn't issued", () => {
        let app: FastifyInstance;
        let player: TestAccount;

        beforeEach(async () => {
            app = await startApp();
            player = await createAccount(app);
            // So that the session has spent a token, which a guess could be mistaken for.
            player = { ...player, ...(await refresh(app, player.refreshToken)).json() };
        });

        const sessionIdOf = () => player.refreshToken.split(".")[0];

        it.each<[string, () => unknown, number, string]>([
            [
                "of an unknown session",
                () => `${crypto.randomUUID()}.${anySecret()}`,
                401,
                "INVALID_REFRESH_TOKEN",
            ],
            [
                "of the session, with another secret",
                () => `${sessionIdOf()}.${anySecret()}`,
                401,
                "INVALID_REFRESH_TOKEN",
            ],
            [
                "of the session, with the hash the database keeps",
                () => "stored hash",
                401,
                "INVALID_REFRESH_TOKEN",
            ],
            [
                "of the session, cut short",
                () => player.refreshToken.slice(0, -1),
                401,
                "INVALID_REFRESH_TOKEN",
            ],
            [
                "of the session, one character longer",
                () => `${player.refreshToken}A`,
                401,
                "INVALID_REFRESH_TOKEN",
            ],
            ["as an access token", () => player.accessToken, 401, "INVALID_REFRESH_TOKEN"],
            [
                "of 10,000 characters",
                () => `${sessionIdOf()}.${"A".repeat(10_000)}`,
                400,
                "BAD_REQUEST",
            ],
            ["that isn't text", () => 42, 400, "BAD_REQUEST"],
            ["that is empty", () => "", 401, "INVALID_REFRESH_TOKEN"],
        ])("%s", async (_name, guess, status, error) => {
            let token = guess();
            if (token === "stored hash") {
                const { refreshTokenHash } = await sessionOf(player.accessToken);
                token = `${sessionIdOf()}.${Buffer.from(refreshTokenHash, "hex").toString("base64url")}`;
            }

            const answer = await refresh(app, token);

            expect(answer.statusCode).toBe(status);
            expect(answer.json()).toMatchObject({ error });
            if (typeof token === "string" && token.length > 0) {
                expect(answer.body).not.toContain(token.split(".").at(-1));
            }
            expect((await sessionOf(player.accessToken)).revokedAt).toBeNull();
            expect((await refresh(app, player.refreshToken)).statusCode).toBe(200);
        });
    });

    it("leaves the session alone for a spent token that would have expired by now", async () => {
        const app = await startApp();
        const first = await createAccount(app);
        now = daysAfterStart(1);
        const second = (await refresh(app, first.refreshToken)).json();
        now = daysAfterStart(50);
        const third = (await refresh(app, second.refreshToken)).json();
        now = daysAfterStart(60);

        const answer = await refresh(app, first.refreshToken);

        expect(answer.json()).toMatchObject({ error: "INVALID_REFRESH_TOKEN" });
        expect((await refresh(app, third.refreshToken)).statusCode).toBe(200);
    });

    it("lets a session that isn't refreshed for 60 days expire, at that moment", async () => {
        const app = await startApp();
        const [before, at, after] = [
            await createAccount(app),
            await createAccount(app),
            await createAccount(app),
        ];

        now = new Date(daysAfterStart(60).getTime() - 1);
        expect((await refresh(app, before.refreshToken)).statusCode).toBe(200);
        now = daysAfterStart(60);
        expect((await refresh(app, at.refreshToken)).json()).toMatchObject({
            error: "SESSION_EXPIRED",
        });
        now = daysAfterStart(61);
        expect((await refresh(app, after.refreshToken)).json()).toMatchObject({
            error: "SESSION_EXPIRED",
        });
        expect((await sessionOf(after.accessToken)).revokedAt).toBeNull();
    });

    it("gives the session 60 more days with each refresh", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        now = daysAfterStart(59);
        const renewed = (await refresh(app, player.refreshToken)).json();

        now = new Date(daysAfterStart(119).getTime() - 1);
        const again = await refresh(app, renewed.refreshToken);
        expect(again.statusCode).toBe(200);

        now = daysAfterStart(179);
        expect((await refresh(app, again.json().refreshToken)).json()).toMatchObject({
            error: "SESSION_EXPIRED",
        });
    });

    it("doesn't move the session's time back on a server whose clock is behind", async () => {
        const ahead = await startApp();
        const behind = await startApp({ clock: { now: () => new Date(now.getTime() - 60_000) } });
        const player = await createAccount(ahead);
        now = daysAfterStart(1);
        const renewed = (await refresh(ahead, player.refreshToken)).json();

        const answer = await refresh(behind, renewed.refreshToken);

        expect(answer.statusCode).toBe(200);
        expect((await sessionOf(player.accessToken)).lastRefreshedAt).toEqual(now);
        now = new Date(daysAfterStart(61).getTime() - 1);
        expect((await refresh(ahead, answer.json().refreshToken)).statusCode).toBe(200);
    });

    it("never ends another session of the account", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const otherDevice = await startSession(player.accountId);

        expect((await refresh(app, player.refreshToken)).statusCode).toBe(200);

        expect((await listBases(app, otherDevice.accessToken)).statusCode).toBe(200);
        expect((await refresh(app, otherDevice.refreshToken)).statusCode).toBe(200);
    });

    it("can't bring a revoked session back", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        await post(app, "/auth/logout", player.headers);

        const answer = await refresh(app, player.refreshToken);

        expect(answer.json()).toMatchObject({ error: "SESSION_REVOKED", reason: "logout" });
        expect(await reasonsOf(player.accessToken)).toEqual(["logout"]);
    });

    describe("at the same time as", () => {
        it("another refresh with the same token, on another server: one current token", async () => {
            const [one, other] = [await startApp(), await startApp()];
            const player = await createAccount(one);

            const answers = await behindSessionLock(player.accessToken, 2, async () => [
                refresh(one, player.refreshToken),
                refresh(other, player.refreshToken),
            ]);

            // The second waited for the first and saw it: a retry, whose pair replaced the first's.
            expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
            const tokens = answers.map((answer) => answer.json().refreshToken);
            const current = await currentHash(player.accessToken);
            const kept = tokens.filter((token) => hashOf(token) === current);
            const replaced = tokens.filter((token) => hashOf(token) !== current);
            expect([kept.length, replaced.length]).toEqual([1, 1]);
            expect((await refresh(other, replaced[0])).json()).toMatchObject({
                error: "SESSION_REVOKED",
                reason: "refresh-reuse",
            });
            expect((await refresh(one, kept[0])).json()).toMatchObject({
                error: "SESSION_REVOKED",
            });
        });

        it("a logout that comes after it: the session ends", async () => {
            const app = await startApp();
            const player = await createAccount(app);

            const [refreshed, loggedOut] = await behindSessionLock(
                player.accessToken,
                2,
                async () => {
                    const refreshing = refresh(app, player.refreshToken);
                    await expectSessions(database, "wait_event_type = 'Lock'", 1);
                    return [refreshing, post(app, "/auth/logout", player.headers)];
                }
            );

            expect([refreshed.statusCode, loggedOut.statusCode]).toEqual([200, 204]);
            expect((await listBases(app, refreshed.json().accessToken)).json()).toMatchObject({
                error: "SESSION_REVOKED",
                reason: "logout",
            });
            expect((await refresh(app, refreshed.json().refreshToken)).json()).toMatchObject({
                error: "SESSION_REVOKED",
                reason: "logout",
            });
        });

        it("a logout that comes before it: the session stays ended", async () => {
            const app = await startApp();
            const player = await createAccount(app);

            const [loggedOut, refreshed] = await behindSessionLock(
                player.accessToken,
                2,
                async () => {
                    const loggingOut = post(app, "/auth/logout", player.headers);
                    await expectSessions(database, "wait_event_type = 'Lock'", 1);
                    return [loggingOut, refresh(app, player.refreshToken)];
                }
            );

            expect(loggedOut.statusCode).toBe(204);
            expect(refreshed.json()).toMatchObject({ error: "SESSION_REVOKED", reason: "logout" });
            expect(await reasonsOf(player.accessToken)).toEqual(["logout"]);
        });
    });
});

const expectReuse = (answer: { json: () => unknown }) =>
    expect(answer.json()).toMatchObject({ error: "SESSION_REVOKED", reason: "refresh-reuse" });

describe("a retry of a refresh", () => {
    it("after a lost answer keeps the session, also after a second lost answer", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const first = await refresh(app, player.refreshToken);
        now = later(10);

        const second = await refresh(app, player.refreshToken);
        now = later(10);
        const third = await refresh(app, player.refreshToken);

        expect([first, second, third].map(({ statusCode }) => statusCode)).toEqual([200, 200, 200]);
        const latest = third.json();
        expect(await currentHash(player.accessToken)).toBe(hashOf(latest.refreshToken));
        expect((await listBases(app, latest.accessToken)).statusCode).toBe(200);
        expect((await refresh(app, latest.refreshToken)).statusCode).toBe(200);
    });

    it("gets a pair that replaces the last one, which then ends the session if used", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const lost = (await refresh(app, player.refreshToken)).json();
        const retried = (await refresh(app, player.refreshToken)).json();

        expectReuse(await refresh(app, lost.refreshToken));
        expect((await listBases(app, retried.accessToken)).json()).toMatchObject({
            reason: "refresh-reuse",
        });
    });

    it("works until 30 seconds after the first use, and not at 30 seconds", async () => {
        const app = await startApp();
        const [before, at] = [await createAccount(app), await createAccount(app)];
        for (const player of [before, at]) {
            expect((await refresh(app, player.refreshToken)).statusCode).toBe(200);
        }
        const firstUse = now;

        now = new Date(firstUse.getTime() + RETRY_SECONDS * 1000 - 1);
        expect((await refresh(app, before.refreshToken)).statusCode).toBe(200);
        now = new Date(firstUse.getTime() + RETRY_SECONDS * 1000);
        expectReuse(await refresh(app, at.refreshToken));
    });

    it("doesn't move the 30 seconds on", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        await refresh(app, player.refreshToken);
        now = later(20);
        expect((await refresh(app, player.refreshToken)).statusCode).toBe(200);

        now = later(RETRY_SECONDS - 20);
        expectReuse(await refresh(app, player.refreshToken));
    });

    it("ends the session once a later token was used, also within 30 seconds", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const next = (await refresh(app, player.refreshToken)).json();
        now = later(5);
        expect((await refresh(app, next.refreshToken)).statusCode).toBe(200);

        now = later(5);
        expectReuse(await refresh(app, player.refreshToken));
    });

    it("never brings back a session that ended", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const next = (await refresh(app, player.refreshToken)).json();
        await post(app, "/auth/logout", { authorization: `Bearer ${next.accessToken}` });

        expect((await refresh(app, player.refreshToken)).json()).toMatchObject({
            error: "SESSION_REVOKED",
            reason: "logout",
        });
        expect(await reasonsOf(player.accessToken)).toEqual(["logout"]);
    });

    it("counts from the first use's saved time on a server whose clock is behind", async () => {
        const ahead = await startApp();
        const behind = await startApp({ clock: { now: () => new Date(now.getTime() - 5000) } });
        const [right, late] = [await createAccount(ahead), await createAccount(ahead)];
        for (const player of [right, late]) {
            await refresh(ahead, player.refreshToken);
        }

        // At once, by its own clock 5 seconds before the first use: still a retry.
        expect((await refresh(behind, right.refreshToken)).statusCode).toBe(200);
        // 35 seconds later: 30 by its clock, so no longer.
        now = later(RETRY_SECONDS + 5);
        expectReuse(await refresh(behind, late.refreshToken));
    });

    it("keeps each replaced token with its own time of issue", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        now = later(60);
        const lost = (await refresh(app, player.refreshToken)).json();
        const firstUse = now;
        now = later(10);
        await refresh(app, player.refreshToken);

        const spent = await database.select().from(schema.spentRefreshTokens);
        expect(new Map(spent.map(({ tokenHash, issuedAt }) => [tokenHash, issuedAt]))).toEqual(
            new Map([
                [hashOf(player.refreshToken), START],
                [hashOf(lost.refreshToken), firstUse],
            ])
        );
        expect(await sessionOf(player.accessToken)).toMatchObject({
            lastRefreshedAt: now,
            retryTokenHash: hashOf(player.refreshToken),
            retryTokenUsedAt: firstUse,
        });
    });

    describe("by a thief with a copy of the token", () => {
        it("who uses it after its owner: the session ends when the owner refreshes next", async () => {
            const app = await startApp();
            const owner = await createAccount(app);
            const copy = owner.refreshToken;
            const owners = (await refresh(app, owner.refreshToken)).json();
            now = later(10);

            const thiefs = await refresh(app, copy);
            expect(thiefs.statusCode).toBe(200);
            expect((await listBases(app, thiefs.json().accessToken)).statusCode).toBe(200);

            now = later(10);
            expectReuse(await refresh(app, owners.refreshToken));
            expect((await listBases(app, thiefs.json().accessToken)).json()).toMatchObject({
                reason: "refresh-reuse",
            });
        });

        it("who uses it first: the session ends when the thief refreshes next", async () => {
            const app = await startApp();
            const owner = await createAccount(app);
            const thiefs = (await refresh(app, owner.refreshToken)).json();
            now = later(10);

            const owners = await refresh(app, owner.refreshToken);
            expect(owners.statusCode).toBe(200);

            now = later(10);
            expectReuse(await refresh(app, thiefs.refreshToken));
            expect((await refresh(app, owners.json().refreshToken)).json()).toMatchObject({
                reason: "refresh-reuse",
            });
        });

        it("who uses it after the owner's next refresh: the session ends at once", async () => {
            const app = await startApp();
            const owner = await createAccount(app);
            const copy = owner.refreshToken;
            const next = (await refresh(app, owner.refreshToken)).json();
            now = later(5);
            const owners = (await refresh(app, next.refreshToken)).json();

            now = later(5);
            expectReuse(await refresh(app, copy));
            expect((await listBases(app, owners.accessToken)).json()).toMatchObject({
                reason: "refresh-reuse",
            });
        });

        it("who uses it after 30 seconds: the session ends at once", async () => {
            const app = await startApp();
            const owner = await createAccount(app);
            const copy = owner.refreshToken;
            const owners = (await refresh(app, owner.refreshToken)).json();

            now = later(RETRY_SECONDS);
            expectReuse(await refresh(app, copy));
            expect((await listBases(app, owners.accessToken)).json()).toMatchObject({
                reason: "refresh-reuse",
            });
        });
    });
});

describe("a new session", () => {
    it("ends the account's other sessions, as signed in elsewhere", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const stranger = await createAccount(app);

        const otherDevice = await startSession(player.accountId, { maxSessionsPerAccount: 1 });

        for (const answer of [
            await listBases(app, player.accessToken),
            await refresh(app, player.refreshToken),
        ]) {
            expect(answer.statusCode).toBe(401);
            expect(answer.json()).toMatchObject({
                error: "SESSION_REVOKED",
                reason: "signed-in-elsewhere",
            });
        }
        expect((await listBases(app, otherDevice.accessToken)).statusCode).toBe(200);
        expect((await listBases(app, stranger.accessToken)).statusCode).toBe(200);
    });

    it("with a higher limit, ends the oldest past it", async () => {
        const app = await startApp();
        const first = await createAccount(app);
        now = daysAfterStart(1);
        const second = await startSession(first.accountId);
        now = daysAfterStart(2);
        const third = await startSession(first.accountId);
        expect(await reasonsOf(first.accessToken)).toEqual([null]);

        now = daysAfterStart(3);
        const fourth = await startSession(first.accountId);

        expect(
            await reasonsOf(
                first.accessToken,
                second.accessToken,
                third.accessToken,
                fourth.accessToken
            )
        ).toEqual(["session-cap", null, null, null]);
        expect((await refresh(app, first.refreshToken)).json()).toMatchObject({
            error: "SESSION_REVOKED",
            reason: "session-cap",
        });
    });

    it("ends an expired session before an older one that lives", async () => {
        const app = await startApp();
        const older = await createAccount(app);
        now = daysAfterStart(1);
        const expired = await startSession(older.accountId);
        now = daysAfterStart(50);
        const renewed = (await refresh(app, older.refreshToken)).json();
        now = daysAfterStart(62);

        const newest = await startSession(older.accountId, { maxSessionsPerAccount: 2 });

        expect(await reasonsOf(older.accessToken, expired.accessToken)).toEqual([
            null,
            "session-cap",
        ]);
        expect((await refresh(app, renewed.refreshToken)).statusCode).toBe(200);
        expect((await listBases(app, newest.accessToken)).statusCode).toBe(200);
    });

    it("is refused for an account that doesn't exist", async () => {
        await (await startApp()).close();

        await expect(startSession(crypto.randomUUID())).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
    });

    describe("at the same time as another of the account", () => {
        it.each([1, 3])(
            "on another server, with a limit of %i, leaves no more",
            async (maxSessionsPerAccount) => {
                const app = await startApp();
                const player = await createAccount(app);
                const older: Array<string> = [player.accessToken];
                for (let other = 1; other < maxSessionsPerAccount; other += 1) {
                    now = daysAfterStart(other);
                    older.push((await startSession(player.accountId)).accessToken);
                }
                now = daysAfterStart(maxSessionsPerAccount);
                const servers = [1, 2].map(() => startServices({ maxSessionsPerAccount }));

                // Both reach the revocation of the oldest session, unless one waits before.
                const started = await behindSessionLock(player.accessToken, 2, async () =>
                    servers.map(({ sessions }) => sessions.start(player.accountId))
                );

                const newer = started.map(({ accessToken }) => accessToken);
                const reasons = await reasonsOf(...older, ...newer);
                expect(reasons.filter((reason) => reason === null)).toHaveLength(
                    maxSessionsPerAccount
                );
            }
        );
    });

    describe("that ends a session being refreshed", () => {
        it("after the refresh: the refreshed session ends", async () => {
            const app = await startApp();
            const player = await createAccount(app);
            const elsewhere = startServices();

            const [refreshed, started] = await behindSessionLock(
                player.accessToken,
                2,
                async () => {
                    const refreshing = refresh(app, player.refreshToken);
                    await expectSessions(database, "wait_event_type = 'Lock'", 1);
                    return [refreshing, elsewhere.sessions.start(player.accountId)];
                }
            );

            expect(refreshed.statusCode).toBe(200);
            const { accessToken } = refreshed.json();
            expect((await listBases(app, accessToken)).json()).toMatchObject({
                error: "SESSION_REVOKED",
                reason: "signed-in-elsewhere",
            });
            expect((await listBases(app, started.accessToken)).statusCode).toBe(200);
        });

        it("before the refresh: the refresh is refused", async () => {
            const app = await startApp();
            const player = await createAccount(app);
            const elsewhere = startServices();

            const [started, refreshed] = await behindSessionLock(
                player.accessToken,
                2,
                async () => {
                    const starting = elsewhere.sessions.start(player.accountId);
                    await expectSessions(database, "wait_event_type = 'Lock'", 1);
                    return [starting, refresh(app, player.refreshToken)];
                }
            );

            expect(refreshed.json()).toMatchObject({
                error: "SESSION_REVOKED",
                reason: "signed-in-elsewhere",
            });
            expect((await listBases(app, started.accessToken)).statusCode).toBe(200);
            expect(await reasonsOf(player.accessToken)).toEqual(["signed-in-elsewhere"]);
        });
    });
});

describe("the session of a request", () => {
    it("is read once, also by a route that changes something", async () => {
        const booted = await startApp();
        await booted.close();
        const { app, verify } = startCountingServer();
        const { headers } = await createAccount(app);
        verify.mockClear();

        const founded = await app.inject({ method: "POST", url: "/bases", headers });

        expect(founded.statusCode).toBe(201);
        expect(verify).toHaveBeenCalledTimes(1);
        const repeat = await app.inject({
            method: "POST",
            url: "/bases",
            headers: { ...headers, "idempotency-key": crypto.randomUUID() },
        });
        expect(repeat.json()).toMatchObject({ error: "BASE_LIMIT_REACHED" });
        expect(verify).toHaveBeenCalledTimes(2);
    });

    it("doesn't wait for work that runs alone", async () => {
        const app = await startApp({ databaseLimits: { lockMs: 500 } });
        const { accessToken } = await createAccount(app);

        await database.transaction(async (transaction) => {
            await transaction.execute(`select pg_advisory_xact_lock(${WORK_LOCK})`);

            expect((await whoAmI(app, accessToken)).statusCode).toBe(200);
            expect((await listBases(app, accessToken)).json()).toMatchObject({
                error: "SERVER_BUSY",
            });
        });
    });

    it("answers SERVER_BUSY when no connection comes free in time", async () => {
        const app = await startApp({
            databasePoolSize: 2,
            databaseLimits: { connectionMs: 300, lockMs: 60_000 },
        });
        const { accessToken } = await createAccount(app);

        const stuck = await database.transaction(async (transaction) => {
            await transaction.execute("lock table accounts in exclusive mode");
            const signUps = [1, 2].map(() => createAccount(app));
            await expectSessions(database, "wait_event_type = 'Lock'", 2);

            const answer = await whoAmI(app, accessToken);

            expect(answer.statusCode).toBe(503);
            expect(answer.json()).toMatchObject({ error: "SERVER_BUSY" });
            return signUps;
        });

        await Promise.all(stuck);
        expect((await whoAmI(app, accessToken)).statusCode).toBe(200);
    });
});

async function prune(app: FastifyInstance) {
    const answer = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(answer.statusCode).toBe(200);
    return answer.json();
}

describe("maintenance", () => {
    it("deletes sessions and spent tokens a lifetime and the margin after their time", async () => {
        const app = await startApp({ maintenanceToken: "maintenance" });
        const unused = await createAccount(app);
        const renewed = await createAccount(app);
        now = daysAfterStart(10);
        const loggedOut = await createAccount(app);
        await post(app, "/auth/logout", loggedOut.headers);
        now = daysAfterStart(50);
        const { refreshToken } = (await refresh(app, renewed.refreshToken)).json();

        // 60 days and the 24 hours of the margin after the start, to the millisecond.
        now = daysAfterStart(61);
        expect(await prune(app)).toMatchObject({ sessions: 0, spentRefreshTokens: 0 });
        now = new Date(now.getTime() + 1);
        expect(await prune(app)).toMatchObject({ sessions: 1, spentRefreshTokens: 1 });

        expect(await database.$count(schema.sessions)).toBe(2);
        expect(await database.$count(schema.spentRefreshTokens)).toBe(0);
        expect((await refresh(app, unused.refreshToken)).json()).toMatchObject({
            error: "INVALID_REFRESH_TOKEN",
        });
        expect((await refresh(app, loggedOut.refreshToken)).json()).toMatchObject({
            error: "SESSION_REVOKED",
            reason: "logout",
        });
        expect((await refresh(app, refreshToken)).statusCode).toBe(200);
    });

    it("deletes a session's spent tokens with it", async () => {
        const app = await startApp({ maintenanceToken: "maintenance" });
        const player = await createAccount(app);
        now = daysAfterStart(1);
        await refresh(app, player.refreshToken);
        now = daysAfterStart(70);

        // The sessions go first, and the spent token with its session.
        expect(await prune(app)).toMatchObject({ sessions: 1, spentRefreshTokens: 0 });

        expect(await database.$count(schema.spentRefreshTokens)).toBe(0);
    });
});

describe("the database", () => {
    it("holds no token that works", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const lost = (await refresh(app, player.refreshToken)).json();
        const { accessToken, refreshToken } = (await refresh(app, player.refreshToken)).json();
        const secrets = [refreshToken, lost.refreshToken, player.refreshToken].map(
            (token) => token.split(".")[1]
        );
        const signatures = [accessToken, lost.accessToken, player.accessToken].map(
            (token) => token.split(".")[1]
        );

        const { rows } = await database.execute<{ name: string }>(
            "select tablename as name from pg_tables where schemaname = 'public'"
        );
        for (const { name } of rows) {
            const { rows: everything } = await database.execute(
                `select t::text as row from "${name}" t`
            );
            for (const { row } of everything) {
                for (const secret of [...secrets, ...signatures]) {
                    expect(row).not.toContain(secret);
                }
            }
        }
        const { rows: hashes } = await database.execute<{ hash: string }>(
            "select refresh_token_hash as hash from sessions union all select retry_token_hash from sessions"
        );
        const { rows: spent } = await database.execute<{ hash: string }>(
            "select token_hash as hash from spent_refresh_tokens"
        );
        // The current token, the one a retry may send, and the two spent ones.
        expect([...hashes, ...spent].map(({ hash }) => hash)).toEqual(
            Array.from({ length: 4 }, () => expect.stringMatching(/^[0-9a-f]{64}$/))
        );
    });
});
