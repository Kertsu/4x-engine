import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";

import { buildApi } from "@4x-engine/api";
import { createServices, DomainEventBus } from "@4x-engine/application";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack, type AppConfig } from "../src/app.js";
import { createAccount, type TestAccount } from "./accounts.js";
import { unbootedPack } from "./content-packs.js";
import { createApp, TEST_AUTH, withActionKeys } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

/** A whole second, so an access token expires exactly its lifetime later. */
const START = new Date("2026-01-01T00:00:00Z");

/** The lifetime of access tokens in production, which these tests use. */
const ACCESS_TOKEN_TTL_SECONDS = 900;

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
            payload: { name: "player", deviceLabel: "  Pixel 8  " },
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
                revokedAt: null,
                revokeReason: null,
                deviceLabel: "Pixel 8",
            },
        ]);
        expect(refreshToken.startsWith(`${payloadOf(accessToken).sessionId}.`)).toBe(true);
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
            payload: { name: "player", deviceLabel: label },
        });

        expect(answer.statusCode).toBe(400);
        expect((await database.execute("select id from accounts")).rows).toEqual([]);
    });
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

/** The services of a server of the test's own, on the test's database and clock. */
function startServices() {
    return createServices({
        pack: loadContentPack(contentPackDir),
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(database),
        domainEvents: new DomainEventBus(() => {}),
        auth: { ...TEST_AUTH, accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS },
    });
}

/** A server of the test's own, whose authenticator counts its checks. */
function startCountingServer() {
    const services = startServices();
    const verify = vi.spyOn(services.authenticator, "verify");
    const app = withActionKeys(buildApi(services));
    onTestFinished(() => app.close());

    return { app, verify };
}

/** Another session of the account, as signing in on another device starts one. */
async function startSession(accountId: string) {
    const { accessToken, refreshToken } = await startServices().sessions.start(accountId);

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

describe("the database", () => {
    it("holds no token that works", async () => {
        const app = await startApp();
        const { accessToken, refreshToken } = await createAccount(app);
        const secret = refreshToken.split(".")[1];
        const signature = accessToken.split(".")[1];

        const { rows } = await database.execute<{ name: string }>(
            "select tablename as name from pg_tables where schemaname = 'public'"
        );
        for (const { name } of rows) {
            const { rows: everything } = await database.execute(
                `select t::text as row from "${name}" t`
            );
            for (const { row } of everything) {
                expect(row).not.toContain(secret);
                expect(row).not.toContain(signature);
            }
        }
        const { rows: hashes } = await database.execute<{ hash: string }>(
            "select refresh_token_hash as hash from sessions"
        );
        expect(hashes).toHaveLength(1);
        expect(hashes[0].hash).toMatch(/^[0-9a-f]{64}$/);
    });
});
