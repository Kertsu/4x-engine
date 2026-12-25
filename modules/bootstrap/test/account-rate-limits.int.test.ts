import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";

import type { Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import type { AppConfig } from "../src/app.js";
import { serverLogger } from "../src/log/server-logger.js";
import { createAccount, type TestAccount } from "./accounts.js";
import { routesOf } from "./api-routes.js";
import { copyFixturePack, fixturePack, writePackInfo } from "./content-packs.js";
import { createApp, createAppAsSent } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const START = new Date("2026-01-01T00:00:00Z");

/** The advisory lock every unit of work holds shared (WORK_LOCK in persistence). */
const WORK_LOCK = 4_000_000_001;

/** PACK_LOCK, which the engine keeps to itself: holding it keeps a booting server waiting. */
const PACK_LOCK = 4_000_000_003;

const PLAYER = "203.0.113.5";
const NEIGHBOUR = "198.51.100.7";
/** A base nobody has. */
const NO_BASE = "00000000-0000-4000-8000-000000000000";
const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "operator" };
const MAINTENANCE = { authorization: "Bearer maintenance" };

/** Small budgets, so that a test reaches them in a few requests. */
const SMALL: Partial<AppConfig> = {
    rateLimitWritesPerSecond: 1,
    rateLimitWritesBurst: 2,
    rateLimitReadsPerSecond: 1,
    rateLimitReadsBurst: 3,
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;
let lines: Array<string>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    now = START;
    lines = [];
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

const later = (seconds: number) => {
    now = new Date(now.getTime() + seconds * 1000);
};

/**
 * A server on the test's database and clock, with small budgets unless `config` says otherwise,
 * logging to `lines`.
 */
async function startApp(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir: fixturePack,
        authSecret: "test",
        clock: { now: () => now },
        identityFake: true,
        adminToken: "admin",
        maintenanceToken: "maintenance",
        logger: serverLogger({ write: (line: string) => void lines.push(line) }),
        ...SMALL,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

type Answer = Awaited<ReturnType<FastifyInstance["inject"]>>;

const read = (app: FastifyInstance, headers: object = {}, from = PLAYER): Promise<Answer> =>
    app.inject({ method: "GET", url: "/accounts/me", headers, remoteAddress: from });

/** A write that changes nothing: a base the account doesn't have. */
const write = (app: FastifyInstance, headers: object = {}, from = PLAYER): Promise<Answer> =>
    app.inject({
        method: "PATCH",
        url: `/bases/${NO_BASE}/profile`,
        headers,
        payload: { name: "Name" },
        remoteAddress: from,
    });

async function statuses(answers: ReadonlyArray<Promise<Answer>>): Promise<Array<number>> {
    return (await Promise.all(answers)).map(({ statusCode }) => statusCode);
}

function expectRateLimited(answer: Answer, retryAfterSeconds: number) {
    expect(answer.statusCode).toBe(429);
    expect(answer.json()).toEqual({ error: "RATE_LIMITED", message: expect.any(String) });
    expect(answer.headers["retry-after"]).toBe(String(retryAfterSeconds));
}

/** The warnings of refused accounts the server logged. */
function warnings(): Array<Record<string, unknown>> {
    return lines
        .map((line): Record<string, unknown> =>
            z.record(z.string(), z.unknown()).parse(JSON.parse(line))
        )
        .filter(({ msg }) => msg === "account rate limited");
}

/**
 * Runs `send` while a transaction of the test holds the work lock exclusively and locks `tables`
 * against any read: a request that took the work lock, or touched those tables, would wait for
 * the test and run out of time.
 */
async function whileDatabaseHeld<T>(tables: string, send: () => Promise<T>): Promise<T> {
    return database.transaction(async (transaction) => {
        await transaction.execute(`select pg_advisory_xact_lock(${WORK_LOCK})`);
        await transaction.execute(`lock table ${tables} in access exclusive mode`);
        return send();
    });
}

describe("writes per account", () => {
    it("past the burst get 429 RATE_LIMITED with Retry-After, and one more every second", async () => {
        const app = await startApp();
        const player = await createAccount(app);

        expect(await statuses([write(app, player.headers), write(app, player.headers)])).toEqual([
            404, 404,
        ]);
        expectRateLimited(await write(app, player.headers), 1);

        later(0.5);
        expectRateLimited(await write(app, player.headers), 1);
        later(0.5);
        expect((await write(app, player.headers)).statusCode).toBe(404);
        expectRateLimited(await write(app, player.headers), 1);

        later(60);
        expect(await statuses([1, 2, 3].map(() => write(app, player.headers)))).toEqual([
            404, 404, 429,
        ]);
    });

    it("are refused before their body is read, and without touching the database", async () => {
        const app = await startApp({ databaseLimits: { lockMs: 2000 } });
        const player = await createAccount(app);
        await write(app, player.headers);
        await write(app, player.headers);

        const answers = await whileDatabaseHeld("sessions, bases, accounts", () =>
            Promise.all([
                write(app, player.headers),
                app.inject({
                    method: "POST",
                    url: "/bases",
                    headers: { ...player.headers, "content-type": "application/json" },
                    payload: "{ not json",
                    remoteAddress: PLAYER,
                }),
            ])
        );

        for (const answer of answers) {
            expectRateLimited(answer, 1);
        }
    });

    it("count every route of the game together, whichever base or route", async () => {
        const app = await startApp();
        const player = await createAccount(app);

        expect(
            (await app.inject({ method: "POST", url: "/bases", headers: player.headers }))
                .statusCode
        ).toBe(201);
        expect((await write(app, player.headers)).statusCode).toBe(404);
        expectRateLimited(
            await app.inject({
                method: "POST",
                url: `/bases/${NO_BASE}/alliance/leave`,
                headers: player.headers,
            }),
            1
        );
    });
});

describe("reads per account", () => {
    it("have a budget of their own, apart from the writes", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        await write(app, player.headers);
        await write(app, player.headers);
        expectRateLimited(await write(app, player.headers), 1);

        expect(await statuses([1, 2, 3, 4].map(() => read(app, player.headers)))).toEqual([
            200, 200, 200, 429,
        ]);
        expectRateLimited(await read(app, player.headers), 1);

        later(1);
        expect((await write(app, player.headers)).statusCode).toBe(404);
        expect((await read(app, player.headers)).statusCode).toBe(200);
    });

    it("let a client load every route of one base at once by default", async () => {
        const defaults = { rateLimitReadsPerSecond: undefined, rateLimitReadsBurst: undefined };
        const app = await startApp(defaults);
        const { headers } = await createAccount(app);
        const urls = (await routesOf(app))
            .filter((route) => /^GET \/(?!health|ready|admin\/|content\/files\/)/.test(route))
            .map((route) => route.replace("GET ", "").replaceAll(/:\w+/g, NO_BASE));

        const answers = await statuses(
            urls.map((url) => app.inject({ url, headers, remoteAddress: PLAYER }))
        );

        expect(answers).not.toContain(429);
        // The burst has room for them and no more, as docs/content-pack/rate-limits.md says.
        expect(await statuses([read(app, headers)])).toEqual([429]);
        expect(urls).toHaveLength(41);
    });

    it("are off with 0 per second, as are writes, each on its own", async () => {
        const app = await startApp({ rateLimitReadsPerSecond: 0 });
        const player = await createAccount(app);

        expect(await statuses([1, 2, 3, 4, 5, 6].map(() => read(app, player.headers)))).toEqual([
            200, 200, 200, 200, 200, 200,
        ]);
        expect(await statuses([1, 2, 3].map(() => write(app, player.headers)))).toEqual([
            404, 404, 429,
        ]);
    });
});

describe("whose budget a request uses", () => {
    it("each account has its own, guests and signed-in accounts alike, at one address", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const signedIn = await app.inject({
            method: "POST",
            url: "/auth/sign-in",
            payload: { provider: "fake", credential: { subject: "someone" } },
            remoteAddress: PLAYER,
        });
        const guest = await app.inject({
            method: "POST",
            url: "/auth/sign-in",
            payload: { provider: "guest", credential: randomBytes(32).toString("base64url") },
            remoteAddress: PLAYER,
        });
        expect([signedIn.statusCode, guest.statusCode]).toEqual([201, 201]);
        const others = [signedIn, guest].map((answer) => ({
            authorization: `Bearer ${answer.json<{ accessToken: string }>().accessToken}`,
        }));

        await write(app, player.headers);
        await write(app, player.headers);
        expectRateLimited(await write(app, player.headers), 1);
        for (const headers of others) {
            expect(await statuses([write(app, headers), write(app, headers)])).toEqual([404, 404]);
            expectRateLimited(await write(app, headers), 1);
        }
    });

    it("follows the account, not the address, so players behind one address don't share", async () => {
        const app = await startApp();
        const player = await createAccount(app);

        expect((await write(app, player.headers, PLAYER)).statusCode).toBe(404);
        expect((await write(app, player.headers, NEIGHBOUR)).statusCode).toBe(404);
        expectRateLimited(await write(app, player.headers, "2001:db8::1"), 1);
    });

    it("without a token this server signed is the address's: none, a forged or a malformed one", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const forged = { authorization: `Bearer ${player.accessToken.slice(0, -2)}xx` };
        const malformed = { authorization: "Bearer not-a-token" };

        expect((await read(app, {}, PLAYER)).statusCode).toBe(401);
        expect((await read(app, forged, PLAYER)).statusCode).toBe(401);
        expect((await read(app, malformed, PLAYER)).statusCode).toBe(401);
        expectRateLimited(await read(app, {}, PLAYER), 1);
        expectRateLimited(await read(app, forged, PLAYER), 1);
        expect((await read(app, {}, NEIGHBOUR)).statusCode).toBe(401);
        expect((await read(app, player.headers, PLAYER)).statusCode).toBe(200);
        expect(warnings()).toEqual([]);
    });

    it("with a genuine token whose time is up is its account's, so a neighbour can't keep it from ACCESS_TOKEN_EXPIRED", async () => {
        const app = await startApp({ accessTokenTtlSeconds: 60 });
        const player = await createAccount(app);
        later(61);

        for (let second = 0; second < 30; second += 1) {
            const flood = await statuses([1, 2, 3, 4, 5].map(() => read(app, {}, PLAYER)));
            expect(flood).toContain(429);
            const expired = await read(app, player.headers, PLAYER);
            expect(expired.statusCode).toBe(401);
            expect(expired.json()).toMatchObject({ error: "ACCESS_TOKEN_EXPIRED" });
            later(1);
        }
    });

    it("an account's expired tokens share one budget apart from its valid ones, so an old token can't use theirs up", async () => {
        const app = await startApp({ accessTokenTtlSeconds: 60 });
        const player = await createAccount(app);
        const refresh = async (refreshToken: string) => {
            const answer = await app.inject({
                method: "POST",
                url: "/auth/refresh",
                payload: { refreshToken },
                remoteAddress: PLAYER,
            });
            expect(answer.statusCode).toBe(200);
            return answer.json<{ accessToken: string; refreshToken: string }>();
        };
        later(30);
        const second = await refresh(player.refreshToken);
        later(61);
        const old = [player.headers, { authorization: `Bearer ${second.accessToken}` }];

        expect(await statuses([1, 2, 3].map(() => read(app, old[0])))).toEqual([401, 401, 401]);
        expectRateLimited(await read(app, old[1]), 1);
        expect(await statuses([1, 2].map(() => write(app, old[1])))).toEqual([401, 401]);
        expectRateLimited(await write(app, old[0]), 1);

        later(30);
        const current = await refresh(second.refreshToken);
        const valid = { authorization: `Bearer ${current.accessToken}` };
        expect(await statuses([1, 2, 3, 4].map(() => read(app, old[0])))).toEqual([
            401, 401, 401, 429,
        ]);
        expect(await statuses([1, 2, 3, 4].map(() => read(app, valid)))).toEqual([
            200, 200, 200, 429,
        ]);
        expect(await statuses([1, 2, 3].map(() => write(app, valid)))).toEqual([404, 404, 429]);
        expect(warnings()).toEqual([
            expect.objectContaining({ accountId: player.accountId, expiredToken: true }),
        ]);
    });

    it("a revoked session's token still uses its account's budget, and gets SESSION_REVOKED within it", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        expect(
            (
                await app.inject({
                    method: "POST",
                    url: "/auth/logout",
                    headers: player.headers,
                    remoteAddress: PLAYER,
                })
            ).statusCode
        ).toBe(204);

        const revoked = await write(app, player.headers);
        expect(revoked.statusCode).toBe(401);
        expect(revoked.json()).toMatchObject({ error: "SESSION_REVOKED" });
        expect((await write(app, player.headers)).statusCode).toBe(401);
        expectRateLimited(await write(app, player.headers), 1);
        expectRateLimited(await write(app, player.headers, NEIGHBOUR), 1);
        expect((await write(app, {}, NEIGHBOUR)).statusCode).toBe(401);
    });
});

describe("routes outside the budgets", () => {
    it("operators', maintenance, signing in and POST /accounts don't count, and aren't limited", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const exempt = [
            () =>
                app.inject({
                    method: "GET",
                    url: `/admin/accounts/${player.accountId}`,
                    headers: ADMIN,
                }),
            () => app.inject({ method: "POST", url: "/maintenance/prune", headers: MAINTENANCE }),
            () =>
                app.inject({
                    method: "POST",
                    url: "/auth/refresh",
                    payload: { refreshToken: "unknown" },
                    headers: player.headers,
                }),
            () =>
                app.inject({
                    method: "POST",
                    url: "/accounts",
                    payload: {},
                    headers: player.headers,
                }),
        ];
        /** Sends each of them as often as twice the largest burst; none may get 429. */
        const sendExempt = async () => {
            for (const send of exempt) {
                const answers = await statuses([1, 2, 3, 4, 5, 6].map(() => send()));
                expect(answers).not.toContain(429);
                expect(answers).not.toContain(500);
            }
        };

        await sendExempt();
        expect(await statuses([1, 2, 3].map(() => write(app, player.headers)))).toEqual([
            404, 404, 429,
        ]);
        expect(await statuses([1, 2, 3, 4].map(() => read(app, player.headers)))).toEqual([
            200, 200, 200, 429,
        ]);
        await sendExempt();
    });

    it("health checks and store notifications are never limited, should they exist", async () => {
        const app = await startApp({ rateLimitReadsBurst: 1, rateLimitWritesBurst: 1 });
        // The server has its own /health and /ready; no store notifies it yet.
        app.post("/webhooks/store", async () => ({ ok: true }));
        const player = await createAccount(app);

        for (const headers of [{}, player.headers]) {
            for (let count = 0; count < 5; count += 1) {
                for (const url of ["/health", "/ready"]) {
                    const answer = await app.inject({ method: "GET", url, headers });
                    expect(answer.statusCode, url).toBe(200);
                }
                // Without a token, a changing route of the test asks for one (see action-keys.ts).
                const notified = await app.inject({
                    method: "POST",
                    url: "/webhooks/store",
                    headers,
                });
                expect(notified.statusCode).not.toBe(429);
            }
        }
        expect((await read(app, player.headers)).statusCode).toBe(200);
        expect((await write(app, player.headers)).statusCode).toBe(404);
    });
});

describe("the warning of a refused account", () => {
    it("is logged once a minute per account, with the account, the budget and the route only", async () => {
        const app = await startApp();
        const [player, other] = [await createAccount(app), await createAccount(app)];
        const refuse = async (account: TestAccount) => {
            for (let count = 0; count < 4; count += 1) {
                await write(app, account.headers);
                await read(app, account.headers);
            }
        };

        await refuse(player);
        await refuse(other);
        later(30);
        await refuse(player);
        expect(warnings()).toEqual([
            expect.objectContaining({
                level: 40,
                accountId: player.accountId,
                budget: "writes",
                expiredToken: false,
                route: "PATCH /bases/:baseId/profile",
            }),
            expect.objectContaining({
                accountId: other.accountId,
                budget: "writes",
                route: "PATCH /bases/:baseId/profile",
            }),
        ]);
        expect(Object.keys(warnings()[0]).toSorted()).toEqual(
            [
                "accountId",
                "budget",
                "expiredToken",
                "hostname",
                "level",
                "msg",
                "pid",
                "reqId",
                "route",
                "time",
            ].toSorted()
        );

        later(30);
        await refuse(player);
        expect(warnings()).toHaveLength(3);
        expect(warnings()[2]).toMatchObject({ accountId: player.accountId });
    });
});

/** The fixture as a version of its own, with `info` in its pack.json. */
async function packFolder(info: Record<string, unknown> = {}): Promise<string> {
    const directory = await copyFixturePack();
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writePackInfo(directory, info);

    return directory;
}

type Manifest = { hash: string; files: Record<string, string> };

async function manifestOf(app: FastifyInstance, account: TestAccount): Promise<Manifest> {
    const answer = await app.inject({
        method: "GET",
        url: "/content/manifest",
        headers: account.headers,
    });
    expect(answer.statusCode).toBe(200);

    return answer.json<Manifest>();
}

describe("beside the refusals of the server and of old apps", () => {
    it("a server that is starting answers SERVER_STARTING over the budget, and takes nothing from it", async () => {
        const player = await createAccount(await startApp());
        const turn = await database.$client.connect();
        onTestFinished(() => turn.release());
        await turn.query(`select pg_advisory_lock(${PACK_LOCK})`);
        let url = "";
        // As sent: a listening server takes no more hooks.
        const starting = createAppAsSent({
            databaseUrl,
            contentPackDir: await packFolder(),
            authSecret: "test",
            clock: { now: () => now },
            ...SMALL,
            listen: async (app) => void (url = await app.listen({ host: "127.0.0.1", port: 0 })),
        });
        await expectSessions(
            database,
            "wait_event = 'advisory' and query like '%pg_advisory_lock(%'",
            1
        );

        for (let count = 0; count < 6; count += 1) {
            const refused = await fetch(`${url}/accounts/me`, { headers: player.headers });
            expect([refused.status, (await refused.json()).error]).toEqual([
                503,
                "SERVER_STARTING",
            ]);
        }

        await turn.query(`select pg_advisory_unlock(${PACK_LOCK})`);
        const app = await starting;
        onTestFinished(() => app.close());
        const answers = [];
        for (let count = 0; count < 4; count += 1) {
            answers.push((await fetch(`${url}/accounts/me`, { headers: player.headers })).status);
        }
        expect(answers).toEqual([200, 200, 200, 429]);
    });

    it("an outdated server answers PACK_OUTDATED, also to an account past its budget", async () => {
        const old = await startApp({ packActiveCheckMs: 20 });
        const player = await createAccount(old);
        expect(await statuses([1, 2, 3].map(() => read(old, player.headers)))).toEqual([
            200, 200, 200,
        ]);
        expectRateLimited(await read(old, player.headers), 1);

        const current = await startApp({ contentPackDir: await packFolder() });
        await expect
            .poll(async () => (await old.inject({ method: "GET", url: "/ready" })).statusCode, WAIT)
            .toBe(503);

        for (const send of [read, write]) {
            const answer = await send(old, player.headers);
            expect(answer.statusCode).toBe(503);
            expect(answer.json()).toMatchObject({ error: "PACK_OUTDATED" });
            expect(answer.headers["retry-after"]).toBe("1");
        }
        // The server with the new pack counts in buckets of its own.
        expect(await statuses([1, 2, 3].map(() => read(current, player.headers)))).toEqual([
            200, 200, 200,
        ]);
    });

    it("an app older than the floor gets CLIENT_UPDATE_REQUIRED over the budget, and it takes nothing from it", async () => {
        const app = await startApp({
            contentPackDir: await packFolder({ minClientVersion: { ios: "1.4" } }),
        });
        const player = await createAccount(app);
        const old = { ...player.headers, "x-client-platform": "ios", "x-client-version": "1.3" };
        const updated = {
            ...player.headers,
            "x-client-platform": "ios",
            "x-client-version": "1.4",
        };

        for (let count = 0; count < 6; count += 1) {
            for (const send of [read, write]) {
                const answer = await send(app, old);
                expect(answer.statusCode).toBe(426);
                expect(answer.json()).toMatchObject({ error: "CLIENT_UPDATE_REQUIRED" });
            }
        }

        expect(await statuses([1, 2, 3].map(() => read(app, updated)))).toEqual([200, 200, 200]);
        expectRateLimited(await read(app, updated), 1);
        expect(await statuses([write(app, updated), write(app, updated)])).toEqual([404, 404]);
        expectRateLimited(await write(app, updated), 1);
        expect((await read(app, old)).statusCode).toBe(426);
    });

    it("a 429 names the pack and isn't kept by caches, as every other answer of the API", async () => {
        const app = await startApp();
        const player = await createAccount(app);
        const { hash } = await manifestOf(app, player);
        await statuses([read(app, player.headers), read(app, player.headers)]);
        await statuses([read(app, {}), read(app, {}), read(app, {})]);

        // An account's refusal, and an address's.
        for (const refused of [await read(app, player.headers), await read(app, {})]) {
            expectRateLimited(refused, 1);
            expect(refused.headers["x-pack-hash"]).toBe(hash);
            expect(refused.headers["cache-control"]).toBe("no-store");
        }
    });

    it("the manifest is a read of its account, as any other", async () => {
        const app = await startApp();
        const player = await createAccount(app);

        await manifestOf(app, player);
        await manifestOf(app, player);
        await manifestOf(app, player);
        expectRateLimited(
            await app.inject({ method: "GET", url: "/content/manifest", headers: player.headers }),
            1
        );
    });

    it("the pack's files are never limited, so players behind one address can download a patch at once", async () => {
        const app = await startApp({ rateLimitReadsBurst: 1 });
        const player = await createAccount(app);
        const keys = Object.values((await manifestOf(app, player)).files);
        expect(keys.length).toBeGreaterThan(1);
        later(1);

        // Twenty players behind one carrier's address, each without a token, and one with.
        for (const headers of [...Array.from({ length: 20 }, () => ({})), player.headers]) {
            const answers = await Promise.all(
                [...keys, "0".repeat(64)].map((key) =>
                    app.inject({
                        method: "GET",
                        url: `/content/files/${key}`,
                        headers,
                        remoteAddress: PLAYER,
                    })
                )
            );
            expect(answers.map(({ statusCode }) => statusCode)).toEqual([
                ...keys.map(() => 200),
                404,
            ]);
        }
        const head = await app.inject({
            method: "HEAD",
            url: `/content/files/${keys[0]}`,
            remoteAddress: PLAYER,
        });
        expect(head.statusCode).toBe(200);

        // Neither the address's budget nor the player's was touched.
        expect((await read(app, {}, PLAYER)).statusCode).toBe(401);
        expect((await read(app, player.headers)).statusCode).toBe(200);
        expectRateLimited(await read(app, player.headers), 1);
    });
});
