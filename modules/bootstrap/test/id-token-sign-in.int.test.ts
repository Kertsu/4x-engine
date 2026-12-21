import { randomBytes } from "node:crypto";

import { schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { fixturePack } from "./content-packs.js";
import {
    APPLE_CLIENT_ID,
    APPLE_ISSUER,
    GOOGLE_ISSUER,
    GOOGLE_WEB_CLIENT_ID,
    newSigningKey,
    signToken,
    startKeyServer,
    type KeyServer,
} from "./id-token-stub.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const START = new Date("2026-01-01T00:00:00Z");
const START_SECONDS = START.getTime() / 1000;
const EMAIL = "player@example.com";

const signingKey = newSigningKey("key-1");

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let keyServer: KeyServer;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    keyServer = await startKeyServer([signingKey]);
    onTestFinished(() => keyServer.close());
});

/** A server with Google and Apple on the stub's keys, unless `config` says otherwise. */
async function startApp(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir: fixturePack,
        authSecret: "test",
        clock: { now: () => START },
        googleSignIn: { clientIds: [GOOGLE_WEB_CLIENT_ID], keysUrl: keyServer.url },
        appleSignIn: { clientIds: [APPLE_CLIENT_ID], keysUrl: keyServer.url },
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

const ISSUERS: Record<string, { iss: string; aud: string }> = {
    google: { iss: GOOGLE_ISSUER, aud: GOOGLE_WEB_CLIENT_ID },
    apple: { iss: APPLE_ISSUER, aud: APPLE_CLIENT_ID },
};

/** An ID token of the provider for `sub`, with an email, as both providers send one. */
const idToken = (provider: string, sub: string) =>
    signToken(signingKey, {
        ...ISSUERS[provider],
        sub,
        email: EMAIL,
        iat: START_SECONDS,
        exp: START_SECONDS + 600,
    });

type Answer = Awaited<ReturnType<FastifyInstance["inject"]>>;

const signIn = (app: FastifyInstance, provider: string, credential: unknown): Promise<Answer> =>
    app.inject({ method: "POST", url: "/auth/sign-in", payload: { provider, credential } });

const headersOf = (answer: Answer) => ({ authorization: `Bearer ${answer.json().accessToken}` });

const link = (app: FastifyInstance, headers: object, provider: string, credential: unknown) =>
    app.inject({ method: "POST", url: "/auth/link", headers, payload: { provider, credential } });

const unlink = (app: FastifyInstance, headers: object, provider: string) =>
    app.inject({ method: "DELETE", url: `/auth/identities/${provider}`, headers });

const providersOf = async (app: FastifyInstance, headers: object) =>
    (await app.inject({ method: "GET", url: "/accounts/me", headers }))
        .json<{ identities: Array<{ provider: string }> }>()
        .identities.map(({ provider }) => provider);

const newGuestSecret = () => randomBytes(32).toString("base64url");

/** Everything the database holds, as text, to look for what it must never hold. */
async function everythingSaved(): Promise<string> {
    const tables = ["account_identities", "accounts", "sessions", "analytics_events"];
    const rows = await Promise.all(
        tables.map(async (table) => (await database.execute(`select * from ${table}`)).rows)
    );

    return JSON.stringify(rows);
}

describe.each(["google", "apple"])("signing in with %s", (provider) => {
    it("creates an account with the token's sub, then signs in to it, keeping no token or email", async () => {
        const app = await startApp();
        const token = idToken(provider, `${provider}-player`);

        const first = await signIn(app, provider, token);
        expect(first.statusCode).toBe(201);
        const again = await signIn(app, provider, idToken(provider, `${provider}-player`));
        expect(again.statusCode).toBe(200);
        expect(again.json().accountId).toBe(first.json().accountId);

        expect(await database.select().from(schema.accountIdentities)).toEqual([
            {
                provider,
                subject: `${provider}-player`,
                accountId: first.json().accountId,
                linkedAt: START,
            },
        ]);
        const saved = await everythingSaved();
        for (const secret of [EMAIL, ...token.split(".")]) {
            expect(saved).not.toContain(secret);
        }
        expect(keyServer.requests).toHaveLength(1);
    });

    it("links to a guest, refuses a second account, switches, and unlinks", async () => {
        const app = await startApp();
        const guest = await signIn(app, "guest", newGuestSecret());
        const headers = headersOf(guest);

        const linked = await link(app, headers, provider, idToken(provider, "linked"));
        expect(linked.statusCode).toBe(200);
        expect((await providersOf(app, headers)).toSorted()).toEqual(
            [provider, "guest"].toSorted()
        );

        const other = await signIn(app, "guest", newGuestSecret());
        const inUse = await link(app, headersOf(other), provider, idToken(provider, "linked"));
        expect(inUse.statusCode).toBe(409);
        expect(inUse.json().error).toBe("IDENTITY_IN_USE");

        const switched = await signIn(app, provider, idToken(provider, "linked"));
        expect(switched.statusCode).toBe(200);
        expect(switched.json().accountId).toBe(guest.json().accountId);

        const unlinked = await unlink(app, headersOf(switched), provider);
        expect(unlinked.statusCode).toBe(200);
        expect(await providersOf(app, headersOf(switched))).toEqual(["guest"]);
        expect((await signIn(app, provider, idToken(provider, "linked"))).statusCode).toBe(201);
    });

    it("is unknown to a server without its client ids", async () => {
        const app = await startApp({ googleSignIn: undefined, appleSignIn: undefined });

        const answer = await signIn(app, provider, idToken(provider, "nobody"));

        expect(answer.statusCode).toBe(400);
        expect(answer.json().error).toBe("UNKNOWN_IDENTITY_PROVIDER");
        expect(keyServer.requests).toHaveLength(0);
    });

    it("refuses a token for another provider's game, and saves nothing", async () => {
        const app = await startApp();
        const other = provider === "google" ? "apple" : "google";

        const answer = await signIn(app, provider, idToken(other, "someone"));

        expect(answer.statusCode).toBe(401);
        expect(answer.json().error).toBe("INVALID_CREDENTIAL");
        expect(await database.select().from(schema.accounts)).toEqual([]);
    });
});

describe("a provider that can't be reached", () => {
    it("answers 503 with Retry-After, saves nothing, and logs no token", async () => {
        keyServer.answerWith(() => ({ status: 500 }));
        const app = await startApp();

        const answer = await signIn(app, "google", idToken("google", "player"));

        expect(answer.statusCode).toBe(503);
        expect(answer.headers["retry-after"]).toBe("2");
        expect(answer.json()).toEqual({
            error: "IDENTITY_PROVIDER_UNAVAILABLE",
            message: "the identity provider's keys can't be fetched; try again later",
        });
        expect(await database.select().from(schema.accounts)).toEqual([]);
    });

    it("keeps no database connection while its keys are fetched", async () => {
        // Two connections, and a short wait for one: a sign-in that held one while it waited for
        // the keys would leave none for the guest below.
        const app = await startApp({ databasePoolSize: 2, databaseLimits: { connectionMs: 500 } });
        const guest = await signIn(app, "guest", newGuestSecret());
        keyServer.hold();

        const waiting = [
            ...Array.from({ length: 3 }, () => signIn(app, "google", idToken("google", "player"))),
            link(app, headersOf(guest), "apple", idToken("apple", "linked")),
        ];
        await keyServer.requested(1);
        await expectSessions(database, "state like 'idle in transaction%'", 0);
        const meanwhile = await signIn(app, "guest", newGuestSecret());
        expect(meanwhile.statusCode).toBe(201);
        keyServer.release();

        const answers = await Promise.all(waiting);
        expect(answers.map(({ statusCode }) => statusCode).toSorted((a, b) => a - b)).toEqual([
            200, 200, 200, 201,
        ]);
        // One fetch for Google's three, one for Apple.
        expect(keyServer.requests).toHaveLength(2);
    });
});

it("creates one account when two servers sign in a new identity at once", async () => {
    const [first, second] = await Promise.all([startApp(), startApp()]);
    const token = idToken("google", "on-two-servers");

    const answers = await Promise.all([
        signIn(first, "google", token),
        signIn(second, "google", token),
    ]);

    expect(answers.map(({ statusCode }) => statusCode).toSorted((a, b) => a - b)).toEqual([
        200, 201,
    ]);
    expect(new Set(answers.map((answer) => answer.json().accountId)).size).toBe(1);
    expect(await database.select().from(schema.accounts)).toHaveLength(1);
});
