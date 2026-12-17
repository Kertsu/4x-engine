import { createHash, randomBytes } from "node:crypto";

import { DomainEventBus, type SessionsRevoked } from "@4x-engine/application";
import { schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { fixturePack } from "./content-packs.js";
import { spawnServer } from "./server-process.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const START = new Date("2026-01-01T00:00:00Z");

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

/** A server on the test's database, with the fake provider unless `config` says otherwise. */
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

/** A device secret as a client makes one: 32 random bytes in base64url. */
const newGuestSecret = () => randomBytes(32).toString("base64url");

type Answer = Awaited<ReturnType<FastifyInstance["inject"]>>;

const signIn = (app: FastifyInstance, provider: string, credential: unknown): Promise<Answer> =>
    app.inject({ method: "POST", url: "/auth/sign-in", payload: { provider, credential } });

/** Signs in and expects that to work: the account, and the headers of its new session. */
async function signedIn(app: FastifyInstance, provider: string, credential: unknown) {
    const answer = await signIn(app, provider, credential);
    expect([200, 201]).toContain(answer.statusCode);
    const { accountId, accessToken } = answer.json<{ accountId: string; accessToken: string }>();

    return { accountId, accessToken, headers: { authorization: `Bearer ${accessToken}` } };
}

const headersOf = (answer: Answer) => ({ authorization: `Bearer ${answer.json().accessToken}` });

const accountOf = (app: FastifyInstance, headers: object) =>
    app.inject({ method: "GET", url: "/accounts/me", headers });

async function identityRows() {
    return database.select().from(schema.accountIdentities);
}

async function countRows(table: string, where = "true"): Promise<number> {
    const { rows } = await database.execute<{ count: number }>(
        `select count(*)::int as count from ${table} where ${where}`
    );
    return rows[0].count;
}

/**
 * Starts the requests while a transaction of the test holds what `hold` locks, waits until
 * `waiting` of them wait for a lock, and lets them go.
 */
async function behindLock(
    hold: string,
    waiting: number,
    start: () => Promise<Array<Promise<Answer>>>
): Promise<Array<Answer>> {
    const started = await database.transaction(async (transaction) => {
        await transaction.execute(hold);
        const requests = await start();
        await expectSessions(database, "wait_event_type = 'Lock'", waiting);
        return requests;
    });

    return Promise.all(started);
}

describe("signing in as a guest", () => {
    it("with a new secret creates an account with it, and a session that works", async () => {
        const app = await startApp();
        const secret = newGuestSecret();

        const answer = await signIn(app, "guest", secret);

        expect(answer.statusCode).toBe(201);
        expect(Object.keys(answer.json()).toSorted()).toEqual([
            "accessToken",
            "accountId",
            "refreshToken",
        ]);
        const { accountId, accessToken } = answer.json();
        const headers = { authorization: `Bearer ${accessToken}` };
        expect((await accountOf(app, headers)).json()).toEqual({
            id: accountId,
            createdAt: START.toISOString(),
            identities: [{ provider: "guest", linkedAt: START.toISOString() }],
        });
        expect(await identityRows()).toEqual([
            {
                provider: "guest",
                subject: createHash("sha256").update(secret).digest("hex"),
                accountId,
                linkedAt: START,
            },
        ]);
    });

    it("with the same secret again reaches the same account, as one device at a time", async () => {
        const app = await startApp();
        const secret = newGuestSecret();
        const first = await signedIn(app, "guest", secret);

        // As a client does whose answer was lost: the same request again.
        const again = await signIn(app, "guest", secret);

        expect(again.statusCode).toBe(200);
        expect(again.json().accountId).toBe(first.accountId);
        const headers = { authorization: `Bearer ${again.json().accessToken}` };
        expect((await accountOf(app, headers)).statusCode).toBe(200);
        expect((await accountOf(app, first.headers)).json()).toMatchObject({
            error: "SESSION_REVOKED",
            reason: "signed-in-elsewhere",
        });
        expect(await countRows("accounts")).toBe(1);
    });

    it("again ends the first session with one event, and a first one publishes none", async () => {
        const bus = new DomainEventBus(() => {});
        const delivered: Array<SessionsRevoked> = [];
        const committed: Array<SessionsRevoked> = [];
        bus.listen("account.sessions-revoked", ({ payload }, { afterCommit }) => {
            delivered.push(payload);
            afterCommit(() => void committed.push(payload));
        });
        const app = await startApp({ domainEvents: bus });
        const secret = newGuestSecret();

        const first = await signedIn(app, "guest", secret);
        await bus.idle();
        expect(delivered).toEqual([]);
        await signedIn(app, "guest", secret);
        await bus.idle();

        const { sessionId } = JSON.parse(
            Buffer.from(first.accessToken.split(".")[0], "base64url").toString("utf8")
        );
        expect(delivered).toEqual([
            {
                accountId: first.accountId,
                sessionIds: [sessionId],
                reason: "signed-in-elsewhere",
            },
        ]);
        expect(committed).toEqual(delivered);
    });

    it("with another secret creates another account", async () => {
        const app = await startApp();

        const one = await signedIn(app, "guest", newGuestSecret());
        const other = await signedIn(app, "guest", newGuestSecret());

        expect(other.accountId).not.toBe(one.accountId);
        expect(await countRows("analytics_events", "kind = 'account.created'")).toBe(2);
    });

    describe("refuses a secret that is", () => {
        const secret = newGuestSecret();
        const lastCharacter = secret.at(-1)!;
        const alphabet = "AEIMQUYcgkosw048";
        // The last character carries 2 unused bits: another with the same 4 others decodes alike.
        const sameBytes =
            secret.slice(0, -1) +
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
                .split("")
                .find(
                    (candidate) =>
                        candidate !== lastCharacter &&
                        Buffer.from(secret.slice(0, -1) + candidate, "base64url").equals(
                            Buffer.from(secret, "base64url")
                        )
                )!;

        it.each([
            ["too short", secret.slice(0, 42)],
            ["padded", `${secret}=`],
            ["in base64, not base64url", `${secret.slice(0, -2)}+/`],
            ["spelled another way", sameBytes],
            ["one byte over and over", "A".repeat(43)],
            ["a few bytes over and over", alphabet.repeat(3)],
            ["longer than 128 characters", newGuestSecret().repeat(4)],
            ["with a space", ` ${secret}`],
            ["a number", 12345],
            ["an object", { secret }],
            ["null", null],
        ])("%s, and saves nothing", async (_, credential) => {
            const app = await startApp();

            const answer = await signIn(app, "guest", credential);

            expect(answer.statusCode).toBe(401);
            expect(answer.json()).toEqual({
                error: "INVALID_CREDENTIAL",
                message: "a guest credential is the base64url of at least 32 random bytes",
            });
            expect(await countRows("accounts")).toBe(0);
        });
    });

    it("refuses a body of more than 16 KiB before reading it", async () => {
        const app = await startApp();

        const answer = await signIn(app, "guest", "A".repeat(17 * 1024));

        expect(answer.statusCode).toBe(413);
        expect(answer.body).not.toContain("AAAA");
        expect(await countRows("accounts")).toBe(0);
    });

    it("keeps no credential anywhere in the database", async () => {
        const app = await startApp();
        const secret = newGuestSecret();
        await signedIn(app, "guest", secret);
        await signIn(app, "guest", secret.slice(0, 42));

        const { rows: tables } = await database.execute<{ name: string }>(
            "select table_name as name from information_schema.tables where table_schema = 'public'"
        );
        for (const { name } of tables) {
            const { rows } = await database.execute<{ text: string | null }>(
                `select string_agg(row::text, ' ') as text from "${name}" as row`
            );
            expect(rows[0].text ?? "").not.toContain(secret.slice(0, 20));
        }
    });

    it("on two servers at once with a new secret creates one account, and both sessions start", async () => {
        const [one, other] = [await startApp(), await startApp()];
        const secret = newGuestSecret();

        // One adds the identity and waits to save its session; the other waits for the identity.
        const answers = await behindLock("lock table sessions in share mode", 2, async () => [
            signIn(one, "guest", secret),
            signIn(other, "guest", secret),
        ]);

        expect(answers.map(({ statusCode }) => statusCode).toSorted((a, b) => a - b)).toEqual([
            200, 201,
        ]);
        const [created, reached] = answers.toSorted((a, b) => b.statusCode - a.statusCode);
        expect(reached.json().accountId).toBe(created.json().accountId);
        expect(await countRows("accounts")).toBe(1);
        expect(await identityRows()).toHaveLength(1);
        expect(await countRows("analytics_events", "kind = 'account.created'")).toBe(1);
        // The one that came second is the device the account is on now.
        expect((await accountOf(one, headersOf(reached))).statusCode).toBe(200);
        expect((await accountOf(one, headersOf(created))).json()).toMatchObject({
            error: "SESSION_REVOKED",
            reason: "signed-in-elsewhere",
        });
    });
});

describe("a provider", () => {
    it("this server doesn't have is refused, without its name", async () => {
        const app = await startApp({ identityFake: false });

        for (const provider of ["google", "fake"]) {
            const answer = await signIn(app, provider, { subject: "player" });

            expect(answer.statusCode).toBe(400);
            expect(answer.json()).toEqual({
                error: "UNKNOWN_IDENTITY_PROVIDER",
                message: "this server has no identity provider of that name",
            });
        }
        expect(await countRows("accounts")).toBe(0);
    });

    it("that isn't a lowercase name, or without a credential, is a bad request", async () => {
        const app = await startApp();

        for (const answer of [
            await signIn(app, "Guest!", newGuestSecret()),
            await signIn(app, "guest", undefined),
        ]) {
            expect(answer.statusCode).toBe(400);
            expect(answer.json()).toMatchObject({ error: "BAD_REQUEST" });
        }
        expect(await countRows("accounts")).toBe(0);
    });
});

describe("the server's log", () => {
    it("never shows a credential, not even a refused one", async () => {
        const server = spawnServer(databaseUrl, { IDENTITY_FAKE: "true" });
        const url = await server.listening();
        const secret = newGuestSecret();
        const weak = "A".repeat(43);
        const post = (path: string, body: object, headers: Record<string, string> = {}) =>
            fetch(`${url}${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body: JSON.stringify(body),
            });

        await post("/auth/sign-in", { provider: "guest", credential: secret });
        await post("/auth/sign-in", { provider: "guest", credential: weak });
        await post("/auth/sign-in", { provider: "guest", credential: secret.slice(0, 42) });
        await post("/auth/sign-in", {
            provider: "fake",
            credential: { subject: "subject-1", email: "me@example.com" },
        });

        await vi.waitUntil(() => (server.output().match(/request completed/g) ?? []).length >= 4);
        for (const hidden of [
            secret.slice(0, 20),
            weak,
            createHash("sha256").update(secret).digest("hex"),
            "subject-1",
            "me@example.com",
        ]) {
            expect(server.output()).not.toContain(hidden);
        }
    });
});
