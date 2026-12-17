import { connect as connectSocket } from "node:net";
import { fileURLToPath } from "node:url";

import { DomainEventBus, type SessionsRevoked } from "@4x-engine/application";
import { schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

const START = new Date("2026-01-01T00:00:00Z");

const DAY_MS = 24 * 60 * 60 * 1000;

/** START and the default grace of 14 days. */
const DELETES_AT = new Date(START.getTime() + 14 * DAY_MS);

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

/** A bus that records each `account.sessions-revoked`. */
function recordingBus() {
    const bus = new DomainEventBus(() => {});
    const revoked: Array<SessionsRevoked> = [];
    bus.listen("account.sessions-revoked", ({ payload }) => {
        revoked.push(payload);
    });

    return { bus, revoked };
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
        maintenanceToken: "maintenance",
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

const askToDelete = (app: FastifyInstance, headers: object) =>
    app.inject({ method: "POST", url: "/accounts/me/deletion", headers });

const takeBack = (app: FastifyInstance, headers: object) =>
    app.inject({ method: "DELETE", url: "/accounts/me/deletion", headers });

const deleteAsOperator = (app: FastifyInstance, accountId: string, headers: object = ADMIN) =>
    app.inject({ method: "POST", url: `/admin/accounts/${accountId}/deletion`, headers });

const me = (app: FastifyInstance, headers: object) =>
    app.inject({ method: "GET", url: "/accounts/me", headers });

const refresh = (app: FastifyInstance, refreshToken: string) =>
    app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });

const lookUp = (app: FastifyInstance, accountId: string) =>
    app.inject({ url: `/admin/accounts/${accountId}`, headers: ADMIN });

async function accountRow(accountId: string) {
    const rows = await database.select().from(schema.accounts);
    return rows.find((row) => row.id === accountId);
}

const revokedByDeletion = { error: "SESSION_REVOKED", reason: "deletion" };

const pending = (deletesAt: Date) => ({
    code: "ACCOUNT_PENDING_DELETION",
    deletesAt: deletesAt.toISOString(),
});

describe("asking for a deletion", () => {
    it("ends every session at once, with one event, and answers the date", async () => {
        const recorder = recordingBus();
        const app = await startApp({ domainEvents: recorder.bus });
        const phone = await device(app, "player");
        const tablet = await device(app, "player");

        const answer = await askToDelete(app, phone.headers);

        expect(answer.statusCode).toBe(201);
        expect(answer.json()).toEqual({ deletesAt: DELETES_AT.toISOString() });
        for (const { headers, refreshToken } of [phone, tablet]) {
            expect((await me(app, headers)).json()).toMatchObject(revokedByDeletion);
            expect((await refresh(app, refreshToken)).json()).toMatchObject(revokedByDeletion);
        }
        expect(recorder.revoked).toEqual([
            {
                accountId: phone.accountId,
                sessionIds: expect.any(Array),
                reason: "deletion",
            },
        ]);
        expect(recorder.revoked[0].sessionIds).toHaveLength(2);
        expect(await accountRow(phone.accountId)).toMatchObject({
            deletionRequestedAt: START,
            deletesAt: DELETES_AT,
            deletionActor: null,
            deletedAt: null,
        });
    });

    it("lets the player sign in while it waits, and tells the date", async () => {
        const app = await startApp();
        const phone = await device(app, "player");
        await askToDelete(app, phone.headers);
        now = new Date(DELETES_AT.getTime() - 1);

        const signedIn = await signIn(app, "player");

        expect(signedIn.statusCode).toBe(200);
        expect(signedIn.json()).toEqual({
            accountId: phone.accountId,
            accessToken: expect.any(String),
            refreshToken: expect.any(String),
            pendingDeletion: pending(DELETES_AT),
        });
        const headers = { authorization: `Bearer ${signedIn.json().accessToken}` };
        expect((await me(app, headers)).json()).toMatchObject({
            deletesAt: DELETES_AT.toISOString(),
        });
        expect((await refresh(app, signedIn.json().refreshToken)).statusCode).toBe(200);
    });

    it("again keeps the first date, and ends no session", async () => {
        const recorder = recordingBus();
        const app = await startApp({ domainEvents: recorder.bus });
        const phone = await device(app, "player");
        await askToDelete(app, phone.headers);
        now = new Date(START.getTime() + 5 * DAY_MS);
        const again = await device(app, "player");

        const answer = await askToDelete(app, again.headers);

        expect(answer.statusCode).toBe(200);
        expect(answer.json()).toEqual({ deletesAt: DELETES_AT.toISOString() });
        expect((await me(app, again.headers)).statusCode).toBe(200);
        expect(recorder.revoked).toHaveLength(1);
        expect(await accountRow(phone.accountId)).toMatchObject({
            deletionRequestedAt: START,
            deletesAt: DELETES_AT,
        });
    });

    it("sent twice, finds its session ended the second time", async () => {
        const app = await startApp();
        const phone = await device(app, "player");

        await askToDelete(app, phone.headers);
        const second = await askToDelete(app, phone.headers);

        expect(second.json()).toMatchObject(revokedByDeletion);
    });

    it("needs a session of the account", async () => {
        const app = await startApp();

        expect((await askToDelete(app, {})).statusCode).toBe(401);
        expect((await takeBack(app, {})).statusCode).toBe(401);
    });

    it("with no grace days is due at once, and still shown at sign-in", async () => {
        const app = await startApp({ accountDeletionGraceDays: 0 });
        const phone = await device(app, "player");

        const answer = await askToDelete(app, phone.headers);

        expect(answer.json()).toEqual({ deletesAt: START.toISOString() });
        expect((await signIn(app, "player")).json().pendingDeletion).toEqual(pending(START));
    });
});

describe("taking a deletion back", () => {
    it("keeps the account, and the sessions it ended stay ended", async () => {
        const app = await startApp();
        const phone = await device(app, "player");
        await askToDelete(app, phone.headers);
        const again = await device(app, "player");

        const answer = await takeBack(app, again.headers);

        expect(answer.statusCode).toBe(204);
        expect((await signIn(app, "player")).json()).not.toHaveProperty("pendingDeletion");
        expect((await me(app, again.headers)).json()).toMatchObject({ deletesAt: null });
        expect((await me(app, phone.headers)).json()).toMatchObject(revokedByDeletion);
        expect(await accountRow(phone.accountId)).toMatchObject({
            deletionRequestedAt: null,
            deletesAt: null,
            deletionActor: null,
        });
    });

    it("twice, or with nothing to take back, changes nothing", async () => {
        const app = await startApp();
        const phone = await device(app, "player");

        expect((await takeBack(app, phone.headers)).statusCode).toBe(204);
        expect((await takeBack(app, phone.headers)).statusCode).toBe(204);
        expect(await accountRow(phone.accountId)).toMatchObject({ deletesAt: null });
    });

    it("then asking again starts a new wait", async () => {
        const app = await startApp();
        const phone = await device(app, "player");
        await askToDelete(app, phone.headers);
        const again = await device(app, "player");
        await takeBack(app, again.headers);
        now = new Date(START.getTime() + DAY_MS);

        const answer = await askToDelete(app, again.headers);

        expect(answer.statusCode).toBe(201);
        expect(answer.json()).toEqual({
            deletesAt: new Date(DELETES_AT.getTime() + DAY_MS).toISOString(),
        });
    });
});

describe("an operator", () => {
    it("asks for a deletion for the player, and the lookup shows who", async () => {
        const recorder = recordingBus();
        const app = await startApp({ domainEvents: recorder.bus });
        const phone = await device(app, "player");

        const answer = await deleteAsOperator(app, phone.accountId);
        const again = await deleteAsOperator(app, phone.accountId);

        expect(answer.statusCode).toBe(201);
        expect(answer.json()).toEqual({ deletesAt: DELETES_AT.toISOString() });
        expect(again.statusCode).toBe(200);
        expect(again.json()).toEqual({ deletesAt: DELETES_AT.toISOString() });
        expect((await me(app, phone.headers)).json()).toMatchObject(revokedByDeletion);
        expect(recorder.revoked).toEqual([expect.objectContaining({ reason: "deletion" })]);
        expect((await lookUp(app, phone.accountId)).json().deletion).toEqual({
            requestedAt: START.toISOString(),
            deletesAt: DELETES_AT.toISOString(),
            actor: "Ops Alice",
            deletedAt: null,
        });
        expect((await signIn(app, "player")).json().pendingDeletion).toEqual(pending(DELETES_AT));
    });

    it("needs the admin token, then the operator's name, and an account", async () => {
        const app = await startApp();
        const phone = await device(app, "player");

        const answers = [
            await deleteAsOperator(app, phone.accountId, {}),
            await deleteAsOperator(app, phone.accountId, { authorization: "Bearer admin" }),
            await deleteAsOperator(app, crypto.randomUUID()),
            await deleteAsOperator(app, "not-an-id"),
        ];

        expect(answers.map((answer) => answer.statusCode)).toEqual([401, 400, 404, 400]);
        expect(answers[1].json().error).toBe("ADMIN_ACTOR_REQUIRED");
        expect(await accountRow(phone.accountId)).toMatchObject({ deletesAt: null });
        expect((await me(app, phone.headers)).statusCode).toBe(200);
    });

    it("refuses the operator's name sent twice over a real connection", async () => {
        const app = await startApp();
        const phone = await device(app, "player");
        const url = new URL(await app.listen({ port: 0, host: "127.0.0.1" }));

        // Node joins a header sent twice into one value; inject can't send it that way.
        const answer = await new Promise<string>((resolve, reject) => {
            const socket = connectSocket(Number(url.port), url.hostname, () =>
                socket.write(
                    [
                        `POST /admin/accounts/${phone.accountId}/deletion HTTP/1.1`,
                        `Host: ${url.host}`,
                        "Authorization: Bearer admin",
                        "X-Admin-Actor: Alice",
                        "X-Admin-Actor: Mallory",
                        "Content-Length: 0",
                        "Connection: close",
                        "",
                        "",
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
        expect(await accountRow(phone.accountId)).toMatchObject({ deletesAt: null });
    });

    it("shows no deletion in the lookup when none was asked for", async () => {
        const app = await startApp();
        const phone = await device(app, "player");

        expect((await lookUp(app, phone.accountId)).json().deletion).toBeNull();
    });
});

describe("a banned account", () => {
    it("can be deleted by an operator, and its sign-in stays the ban", async () => {
        const app = await startApp();
        const phone = await device(app, "player");
        await app.inject({
            method: "POST",
            url: `/admin/accounts/${phone.accountId}/ban`,
            headers: ADMIN,
            payload: { reasonCode: "spam" },
        });

        const answer = await deleteAsOperator(app, phone.accountId);

        expect(answer.statusCode).toBe(201);
        const signedIn = await signIn(app, "player");
        expect(signedIn.statusCode).toBe(403);
        expect(signedIn.json().error).toBe("ACCOUNT_BANNED");
    });
});
