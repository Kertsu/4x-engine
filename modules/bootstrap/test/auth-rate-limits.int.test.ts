import type { Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { fixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const START = new Date("2026-01-01T00:00:00Z");

/** The advisory lock every unit of work holds shared (WORK_LOCK in persistence). */
const WORK_LOCK = 4_000_000_001;

const PLAYER = "203.0.113.5";
const NEIGHBOUR = "198.51.100.7";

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

const later = (seconds: number) => {
    now = new Date(now.getTime() + seconds * 1000);
};

/** A server on the test's database and clock, with the limits `config` gives, others off. */
async function startApp(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir: fixturePack,
        authSecret: "test",
        clock: { now: () => now },
        identityFake: true,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

type Answer = Awaited<ReturnType<FastifyInstance["inject"]>>;

const signIn = (app: FastifyInstance, subject: string, from = PLAYER): Promise<Answer> =>
    app.inject({
        method: "POST",
        url: "/auth/sign-in",
        payload: { provider: "fake", credential: { subject } },
        remoteAddress: from,
    });

async function statuses(answers: Promise<ReadonlyArray<Answer>> | ReadonlyArray<Answer>) {
    return (await answers).map(({ statusCode }) => statusCode);
}

function expectRateLimited(answer: Answer, retryAfterSeconds: number) {
    expect(answer.statusCode).toBe(429);
    expect(answer.json()).toEqual({ error: "RATE_LIMITED", message: expect.any(String) });
    expect(answer.headers["retry-after"]).toBe(String(retryAfterSeconds));
}

async function countAccounts(): Promise<number> {
    const { rows } = await database.execute<{ count: number }>(
        "select count(*)::int as count from accounts"
    );
    return rows[0].count;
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

/**
 * Starts the requests while a transaction of the test holds what `hold` locks, waits until
 * `waiting` of them wait for a lock, runs `meanwhile`, and lets them go.
 */
async function behindLock<T>(
    hold: string,
    waiting: number,
    start: () => Array<Promise<Answer>>,
    meanwhile: () => Promise<T>
): Promise<[Array<Answer>, T]> {
    const [started, during] = await database.transaction(async (transaction) => {
        await transaction.execute(hold);
        const requests = start();
        await expectSessions(database, "wait_event_type = 'Lock'", waiting);
        return [requests, await meanwhile()] as const;
    });

    return [await Promise.all(started), during];
}

describe("requests per address per minute", () => {
    const limited = { authRequestsPerMinutePerIp: 3 };

    it("past the limit get 429 RATE_LIMITED with Retry-After, on every auth route, and other addresses don't", async () => {
        const app = await startApp(limited);

        expect(await statuses(Promise.all([1, 2, 3].map((n) => signIn(app, `p${n}`))))).toEqual([
            201, 201, 201,
        ]);

        expectRateLimited(await signIn(app, "p4"), 60);
        const refresh = await app.inject({
            method: "POST",
            url: "/auth/refresh",
            payload: { refreshToken: "x" },
            remoteAddress: PLAYER,
        });
        expectRateLimited(refresh, 60);
        const created = await app.inject({
            method: "POST",
            url: "/accounts",
            payload: {},
            remoteAddress: PLAYER,
        });
        expectRateLimited(created, 60);
        expect((await signIn(app, "p5", NEIGHBOUR)).statusCode).toBe(201);
        expect(await countAccounts()).toBe(4);
    });

    it("are refused before their body is read, and without touching the database", async () => {
        const app = await startApp({
            authRequestsPerMinutePerIp: 1,
            databaseLimits: { lockMs: 2000 },
        });
        expect((await signIn(app, "first")).statusCode).toBe(201);

        const answers = await whileDatabaseHeld("accounts, account_identities, sessions", () =>
            Promise.all([
                signIn(app, "first"),
                app.inject({
                    method: "POST",
                    url: "/auth/sign-in",
                    headers: { "content-type": "application/json" },
                    payload: "{ not json",
                    remoteAddress: PLAYER,
                }),
                app.inject({
                    method: "POST",
                    url: "/auth/sign-in",
                    payload: { provider: "fake", credential: { subject: "x".repeat(20_000) } },
                    remoteAddress: PLAYER,
                }),
            ])
        );

        for (const answer of answers) {
            expectRateLimited(answer, 60);
        }
    });

    it("count again once the window has ended, which Retry-After says, in whole seconds", async () => {
        const app = await startApp({ authRequestsPerMinutePerIp: 1 });
        expect((await signIn(app, "first")).statusCode).toBe(201);

        later(20.5);
        expectRateLimited(await signIn(app, "first"), 40);
        later(39);
        expectRateLimited(await signIn(app, "first"), 1);
        later(1);
        expect((await signIn(app, "first")).statusCode).toBe(200);
    });

    it("count an IPv6 address by its /64 prefix, and an IPv4 address in IPv6 form as itself", async () => {
        const app = await startApp({ authRequestsPerMinutePerIp: 1 });

        expect((await signIn(app, "a", "2001:db8:1:2::1")).statusCode).toBe(201);
        expectRateLimited(await signIn(app, "b", "2001:db8:1:2:abcd:ef::9"), 60);
        expect((await signIn(app, "c", "2001:db8:1:3::1")).statusCode).toBe(201);

        expect((await signIn(app, "d", "::ffff:203.0.113.9")).statusCode).toBe(201);
        expectRateLimited(await signIn(app, "e", "203.0.113.9"), 60);
    });

    it("leave the game's routes alone", async () => {
        const app = await startApp({ authRequestsPerMinutePerIp: 1 });
        const answer = await signIn(app, "player");
        const headers = { authorization: `Bearer ${answer.json().accessToken}` };

        const founded = await app.inject({
            method: "POST",
            url: "/bases",
            headers,
            remoteAddress: PLAYER,
        });
        expect(founded.statusCode).toBe(201);
        for (const url of ["/accounts/me", "/accounts/me/bases", "/accounts/me", "/time"]) {
            const read = await app.inject({ method: "GET", url, headers, remoteAddress: PLAYER });
            expect(read.statusCode, url).toBe(200);
        }
        expectRateLimited(
            await app.inject({
                method: "POST",
                url: "/auth/logout",
                headers,
                remoteAddress: PLAYER,
            }),
            60
        );
    });
});

/** A server's config with this limit of new accounts. */
const limited = (newAccounts: number): Partial<AppConfig> => ({
    authNewAccountsPerHourPerIp: newAccounts,
});

describe("new accounts per address per hour", () => {
    it("are used up only by sign-ins that create an account: known ones, and a lost answer sent again, still sign in", async () => {
        const app = await startApp(limited(2));
        expect(await statuses([await signIn(app, "one"), await signIn(app, "one")])).toEqual([
            201, 200,
        ]);
        expect((await signIn(app, "two")).statusCode).toBe(201);

        later(600);
        expectRateLimited(await signIn(app, "three"), 3000);
        expectRateLimited(
            await app.inject({
                method: "POST",
                url: "/accounts",
                payload: {},
                remoteAddress: PLAYER,
            }),
            3000
        );
        expect(await statuses([await signIn(app, "one"), await signIn(app, "two")])).toEqual([
            200, 200,
        ]);
        expect((await signIn(app, "three", NEIGHBOUR)).statusCode).toBe(201);
        expect(await countAccounts()).toBe(3);

        later(2999);
        expectRateLimited(await signIn(app, "four"), 1);
        later(1);
        expect((await signIn(app, "four")).statusCode).toBe(201);
    });

    it("are refused without a lock or a write", async () => {
        const app = await startApp({ ...limited(1), databaseLimits: { lockMs: 2000 } });
        expect((await signIn(app, "one")).statusCode).toBe(201);

        const refused = await whileDatabaseHeld("accounts, sessions", () => signIn(app, "two"));

        expectRateLimited(refused, 3600);
        expect(await countAccounts()).toBe(1);
    });

    it("refuse an identity known when read first and unlinked before the sign-in's transaction", async () => {
        const app = await startApp(limited(1));
        expect((await signIn(app, "one")).statusCode).toBe(201);

        // It reads the identity without a lock and waits for the work lock, while the identity is
        // removed.
        const [refused] = await database.transaction(async (transaction) => {
            await transaction.execute(`select pg_advisory_xact_lock(${WORK_LOCK})`);
            const answer = signIn(app, "one");
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            await transaction.execute("delete from account_identities where subject = 'one'");
            // In an array, so the transaction doesn't wait for it.
            return [answer];
        });

        expectRateLimited(await refused, 3600);
        expect(await countAccounts()).toBe(1);
    });

    it("are given back by a sign-in or a POST /accounts that fails", async () => {
        const app = await startApp({ ...limited(1), databaseLimits: { lockMs: 300 } });
        const invalid = await app.inject({
            method: "POST",
            url: "/auth/sign-in",
            payload: { provider: "fake", credential: { name: "nobody" } },
            remoteAddress: PLAYER,
        });
        expect(invalid.statusCode).toBe(401);

        // Their accounts wait for the test's lock until their time is up.
        const busy = await database.transaction(async (transaction) => {
            await transaction.execute("lock table accounts in access exclusive mode");
            return [
                await signIn(app, "busy"),
                await app.inject({
                    method: "POST",
                    url: "/accounts",
                    payload: {},
                    remoteAddress: PLAYER,
                }),
            ];
        });
        expect(busy.map((answer) => answer.json().error)).toEqual(["SERVER_BUSY", "SERVER_BUSY"]);

        expect((await signIn(app, "one")).statusCode).toBe(201);
        expect(await countAccounts()).toBe(1);
    });

    it("are used once by two sign-ins at once with one new identity, of which one runs again", async () => {
        const app = await startApp(limited(2));

        // One adds the identity and waits to save its session; the other waits for the identity,
        // then runs again and signs in to the account the first created.
        const [answers] = await behindLock(
            "lock table sessions in share mode",
            2,
            () => [signIn(app, "same"), signIn(app, "same")],
            async () => {}
        );

        expect((await statuses(answers)).toSorted((a, b) => a - b)).toEqual([200, 201]);
        expect((await signIn(app, "other")).statusCode).toBe(201);
        expectRateLimited(await signIn(app, "third"), 3600);
        expect(await countAccounts()).toBe(2);
    });

    it("never let two sign-ins at once both take the last place", async () => {
        const app = await startApp(limited(1));

        // The first has created its account and waits to save its session when the second comes.
        const [[first], second] = await behindLock(
            "lock table sessions in share mode",
            1,
            () => [signIn(app, "first")],
            () => signIn(app, "second")
        );

        expect(first.statusCode).toBe(201);
        expectRateLimited(second, 3600);
        expect(await countAccounts()).toBe(1);
    });

    it("are counted by each server for itself", async () => {
        const [one, other] = [await startApp(limited(1)), await startApp(limited(1))];

        expect((await signIn(one, "a")).statusCode).toBe(201);
        expectRateLimited(await signIn(one, "b"), 3600);
        expect((await signIn(other, "b")).statusCode).toBe(201);
        expect(await countAccounts()).toBe(2);
    });
});

/** Listens on the loopback address and signs in through it, with `forwardedFor` if given. */
async function listening(config: Partial<AppConfig>) {
    const app = await startApp({ authRequestsPerMinutePerIp: 1, ...config });
    const url = await app.listen({ host: "127.0.0.1", port: 0 });

    return async (subject: string, forwardedFor?: string) => {
        const answer = await fetch(`${url}/auth/sign-in`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...(forwardedFor && { "x-forwarded-for": forwardedFor }),
            },
            body: JSON.stringify({ provider: "fake", credential: { subject } }),
        });
        await answer.body?.cancel();

        return answer.status;
    };
}

describe("whose address a request is from, over a real connection", () => {
    it("is the connection's, whatever X-Forwarded-For says, unless a proxy is trusted", async () => {
        const send = await listening({});

        expect(await send("a", "198.51.100.1")).toBe(201);
        expect(await send("b", "198.51.100.2")).toBe(429);
        expect(await send("c")).toBe(429);
    });

    it.each([
        ["by address", ["127.0.0.1"]],
        ["by range name", ["loopback"]],
        ["by count", 1],
    ] as const)(
        "is what a trusted proxy says, %s, and not what the client added before it",
        async (_, trustProxy) => {
            const send = await listening({ trustProxy });

            expect(await send("a", "198.51.100.1")).toBe(201);
            expect(await send("b", "198.51.100.2")).toBe(201);
            expect(await send("c", "198.51.100.1")).toBe(429);
            // The proxy adds the address it saw last; what the client put before it counts for
            // nothing.
            expect(await send("d", "198.51.100.1, 198.51.100.3")).toBe(201);
            expect(await send("e", "198.51.100.2, 198.51.100.3")).toBe(429);
        }
    );
});
