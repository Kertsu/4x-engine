import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
    createServices,
    DomainEventBus,
    type AuthSettings,
    type SessionsRevoked,
} from "@4x-engine/application";
import { RetryWork, type SessionRevocation } from "@4x-engine/core";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack, type AppConfig } from "../src/app.js";
import { createAccount, type TestAccount } from "./accounts.js";
import { unbootedPack } from "./content-packs.js";
import { createApp, TEST_AUTH } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

const START = new Date("2026-01-01T00:00:00Z");

/** How long a spent refresh token may be sent again (REFRESH_RETRY_SECONDS). */
const RETRY_SECONDS = 30;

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
 * A bus that records each `account.sessions-revoked` its listener gets in the transaction
 * (`delivered`), and each that its after-commit work gets once the transaction committed
 * (`committed`). `idle` waits for the after-commit work.
 */
function recordingBus() {
    const bus = new DomainEventBus(() => {});
    const delivered: Array<SessionsRevoked> = [];
    const committed: Array<SessionsRevoked> = [];
    bus.listen("account.sessions-revoked", ({ payload }, { afterCommit }) => {
        delivered.push(payload);
        afterCommit(() => void committed.push(payload));
    });

    return { bus, delivered, committed, idle: () => bus.idle() };
}

type Recorder = ReturnType<typeof recordingBus>;

/** A server on the test's database and clock, whose events `recorder` records. */
async function startApp(
    recorder: Recorder,
    config: Partial<AppConfig> = {}
): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: TEST_AUTH.secret,
        clock: { now: () => now },
        domainEvents: recorder.bus,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

/** The services of a server of the test's own, on a pool of its own, publishing on `bus`. */
function startServices(bus: DomainEventBus, auth: Partial<AuthSettings> = {}) {
    return createServices({
        pack: loadContentPack(contentPackDir),
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(connectForTest(databaseUrl)),
        domainEvents: bus,
        auth: { ...TEST_AUTH, ...auth },
    });
}

/** Another session of the account, started where no event of it is recorded, under a limit of 3. */
async function startSession(accountId: string): Promise<TestAccount> {
    const services = startServices(new DomainEventBus(() => {}), { maxSessionsPerAccount: 3 });
    const { accessToken, refreshToken } = await services.sessions.start(accountId);

    return {
        accountId,
        accessToken,
        refreshToken,
        headers: { authorization: `Bearer ${accessToken}` },
    };
}

const sessionIdOf = ({ accessToken }: TestAccount): string =>
    JSON.parse(Buffer.from(accessToken.split(".")[0], "base64url").toString("utf8")).sessionId;

/** The caller as the routes see it, for calling a service directly. */
const callerOf = (account: TestAccount) => ({
    accountId: account.accountId,
    sessionId: sessionIdOf(account),
    expiresAt: new Date(now.getTime() + 60_000),
});

const post = (app: FastifyInstance, url: string, account: TestAccount) =>
    app.inject({ method: "POST", url, headers: account.headers });

const refresh = (app: FastifyInstance, refreshToken: string) =>
    app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });

/** Why each of these sessions was revoked, in the same order: null for one that wasn't. */
async function reasonsOf(...accounts: Array<TestAccount>) {
    const rows = await database.select().from(schema.sessions);
    const reasons = new Map(rows.map((row) => [row.id, row.revokeReason]));
    return accounts.map((account) => reasons.get(sessionIdOf(account)));
}

/** The event, with its ids sorted, so that it can be compared with one whose order is unknown. */
const sorted = ({ sessionIds, ...rest }: SessionsRevoked) => ({
    ...rest,
    sessionIds: sessionIds === "all" ? sessionIds : sessionIds.toSorted(),
});

/**
 * Holds the lock of `lockedRow` while `start` sends requests, until `waiting` of them wait for
 * it, then lets go. Returns their answers.
 */
async function behindLock<Answer>(
    lockedRow: string,
    waiting: number,
    start: () => Array<Promise<Answer>>
): Promise<Array<Answer>> {
    const answers = await database.transaction(async (transaction) => {
        await transaction.execute(`${lockedRow} for update`);
        const started = start();
        await expectSessions(database, "wait_event_type = 'Lock'", waiting);
        return started;
    });

    return Promise.all(answers);
}

/** Ends sessions in work of its own, as a ban or a deletion would, which `then` may fail. */
function revoke(recorder: Recorder, revocation: SessionRevocation, then: () => void = () => {}) {
    const services = startServices(recorder.bus);
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl));

    return recorder.bus.run(unitOfWork, async (repositories, domainEvents) => {
        await services.sessions.revokeSessions({ ...repositories, domainEvents }, revocation);
        then();
    });
}

describe("account.sessions-revoked", () => {
    it("is published once by a logout, with the caller's session, and after commit", async () => {
        const recorder = recordingBus();
        const app = await startApp(recorder);
        const player = await createAccount(app);
        const otherDevice = await startSession(player.accountId);

        expect((await post(app, "/auth/logout", player)).statusCode).toBe(204);
        await recorder.idle();

        const event = {
            accountId: player.accountId,
            sessionIds: [sessionIdOf(player)],
            reason: "logout",
        };
        expect(recorder.delivered).toEqual([event]);
        expect(recorder.committed).toEqual([event]);
        expect(await reasonsOf(player, otherDevice)).toEqual(["logout", null]);
    });

    it("lists every session that signing out everywhere ended, and no other", async () => {
        const recorder = recordingBus();
        const app = await startApp(recorder);
        const player = await createAccount(app);
        const [second, third] = [
            await startSession(player.accountId),
            await startSession(player.accountId),
        ];
        await post(app, "/auth/logout", second);
        const stranger = await createAccount(app);
        recorder.delivered.length = 0;
        await recorder.idle();
        recorder.committed.length = 0;

        expect((await post(app, "/auth/sign-out-everywhere", third)).statusCode).toBe(204);
        await recorder.idle();

        const event = sorted({
            accountId: player.accountId,
            sessionIds: [sessionIdOf(player), sessionIdOf(third)],
            reason: "sign-out-everywhere",
        });
        expect(recorder.delivered.map(sorted)).toEqual([event]);
        expect(recorder.committed.map(sorted)).toEqual([event]);
        expect(await reasonsOf(player, second, third, stranger)).toEqual([
            "sign-out-everywhere",
            "logout",
            "sign-out-everywhere",
            null,
        ]);
    });

    it("is published by a new session that ends the others, as signed in elsewhere", async () => {
        const app = await startApp(recordingBus());
        const player = await createAccount(app);
        const recorder = recordingBus();

        await startServices(recorder.bus).sessions.start(player.accountId);
        await recorder.idle();

        const event = {
            accountId: player.accountId,
            sessionIds: [sessionIdOf(player)],
            reason: "signed-in-elsewhere",
        };
        expect(recorder.delivered).toEqual([event]);
        expect(recorder.committed).toEqual([event]);
    });

    it("is published by a new session past the limit, for the oldest only", async () => {
        const app = await startApp(recordingBus());
        const player = await createAccount(app);
        const recorder = recordingBus();
        const services = startServices(recorder.bus, { maxSessionsPerAccount: 2 });

        now = new Date(START.getTime() + 1000);
        await services.sessions.start(player.accountId);
        await recorder.idle();
        expect(recorder.committed).toEqual([]);

        now = new Date(START.getTime() + 2000);
        await services.sessions.start(player.accountId);
        await recorder.idle();

        const event = {
            accountId: player.accountId,
            sessionIds: [sessionIdOf(player)],
            reason: "session-cap",
        };
        expect(recorder.delivered).toEqual([event]);
        expect(recorder.committed).toEqual([event]);
    });

    it("is not published by a new account, which ends no session", async () => {
        const recorder = recordingBus();
        const app = await startApp(recorder);

        await createAccount(app);
        await recorder.idle();

        expect(recorder.delivered).toEqual([]);
        expect(recorder.committed).toEqual([]);
    });

    it("is committed by a refresh that ends its session, which is then refused", async () => {
        const recorder = recordingBus();
        const app = await startApp(recorder);
        const player = await createAccount(app);
        expect((await refresh(app, player.refreshToken)).statusCode).toBe(200);
        now = new Date(START.getTime() + RETRY_SECONDS * 1000);

        const refused = await refresh(app, player.refreshToken);
        await recorder.idle();

        expect(refused.statusCode).toBe(401);
        expect(refused.json()).toMatchObject({ error: "SESSION_REVOKED", reason: "refresh-reuse" });
        const event = {
            accountId: player.accountId,
            sessionIds: [sessionIdOf(player)],
            reason: "refresh-reuse",
        };
        expect(recorder.delivered).toEqual([event]);
        expect(recorder.committed).toEqual([event]);
        expect(await reasonsOf(player)).toEqual(["refresh-reuse"]);

        // Ids only: neither a token nor the hash the database keeps of one.
        const secret = player.refreshToken.split(".")[1];
        const hash = createHash("sha256").update(secret).digest("hex");
        const sent = JSON.stringify(recorder.committed);
        for (const kept of [secret, hash, player.accessToken, player.refreshToken]) {
            expect(sent).not.toContain(kept);
        }
    });

    describe("is not published for a session that had ended", () => {
        it("by a logout sent again", async () => {
            const recorder = recordingBus();
            const services = startServices(recorder.bus);
            const player = await createAccount(await startApp(recordingBus()));

            await services.sessions.logout(callerOf(player));
            await services.sessions.logout(callerOf(player));
            await recorder.idle();

            expect(recorder.delivered).toHaveLength(1);
            expect(recorder.committed).toHaveLength(1);
        });

        it("by signing out everywhere again", async () => {
            const recorder = recordingBus();
            const services = startServices(recorder.bus);
            const player = await createAccount(await startApp(recordingBus()));

            await services.sessions.signOutEverywhere(callerOf(player));
            await services.sessions.signOutEverywhere(callerOf(player));
            await recorder.idle();

            expect(recorder.delivered.map(({ reason }) => reason)).toEqual(["sign-out-everywhere"]);
            expect(recorder.committed).toHaveLength(1);
        });

        it("by a spent refresh token sent again", async () => {
            const recorder = recordingBus();
            const app = await startApp(recorder);
            const player = await createAccount(app);
            await refresh(app, player.refreshToken);
            now = new Date(START.getTime() + RETRY_SECONDS * 1000);
            await refresh(app, player.refreshToken);

            const again = await refresh(app, player.refreshToken);
            await recorder.idle();

            expect(again.json()).toMatchObject({ reason: "refresh-reuse" });
            expect(recorder.delivered).toHaveLength(1);
            expect(recorder.committed).toHaveLength(1);
        });
    });

    describe("ends sessions at the same time as another call, once", () => {
        it("two logouts of one session on two servers", async () => {
            const recorders = [recordingBus(), recordingBus()];
            const [first, second] = await Promise.all(recorders.map((each) => startApp(each)));
            const player = await createAccount(first);

            // Both have checked the session, and wait for its row to revoke it.
            const answers = await behindLock(
                `select id from sessions where id = '${sessionIdOf(player)}'`,
                2,
                () => [post(first, "/auth/logout", player), post(second, "/auth/logout", player)]
            );
            await Promise.all(recorders.map(({ idle }) => idle()));

            expect(answers.map(({ statusCode }) => statusCode)).toEqual([204, 204]);
            const delivered = recorders.flatMap((each) => each.delivered);
            const committed = recorders.flatMap((each) => each.committed);
            const event = {
                accountId: player.accountId,
                sessionIds: [sessionIdOf(player)],
                reason: "logout",
            };
            expect(delivered).toEqual([event]);
            expect(committed).toEqual([event]);
        });

        it("signing out everywhere on two servers", async () => {
            const recorders = [recordingBus(), recordingBus()];
            const [first, second] = await Promise.all(recorders.map((each) => startApp(each)));
            const player = await createAccount(first);
            const otherDevice = await startSession(player.accountId);

            // Both have checked their sessions, and wait for the account's row.
            const answers = await behindLock(
                `select id from accounts where id = '${player.accountId}'`,
                2,
                () => [
                    post(first, "/auth/sign-out-everywhere", player),
                    post(second, "/auth/sign-out-everywhere", otherDevice),
                ]
            );
            await Promise.all(recorders.map(({ idle }) => idle()));

            expect(answers.map(({ statusCode }) => statusCode)).toEqual([204, 204]);
            const committed = recorders.flatMap((each) => each.committed);
            expect(committed.map(sorted)).toEqual([
                sorted({
                    accountId: player.accountId,
                    sessionIds: [sessionIdOf(player), sessionIdOf(otherDevice)],
                    reason: "sign-out-everywhere",
                }),
            ]);
            expect(recorders.flatMap((each) => each.delivered)).toHaveLength(1);
        });
    });

    describe("from work that doesn't commit at first", () => {
        it("reaches no listener, before or after commit, when the work fails", async () => {
            const player = await createAccount(await startApp(recordingBus()));
            const recorder = recordingBus();

            const failing = revoke(
                recorder,
                { accountId: player.accountId, sessionIds: "all", reason: "ban" },
                () => {
                    throw new Error("the work fails after the revocation");
                }
            );

            await expect(failing).rejects.toThrow("the work fails");
            await recorder.idle();
            expect(recorder.delivered).toEqual([]);
            expect(recorder.committed).toEqual([]);
            expect(await reasonsOf(player)).toEqual([null]);
        });

        it("reaches each listener once when the unit of work runs again", async () => {
            const player = await createAccount(await startApp(recordingBus()));
            const recorder = recordingBus();
            let tries = 0;

            await revoke(
                recorder,
                { accountId: player.accountId, sessionIds: "all", reason: "deletion" },
                () => {
                    tries += 1;
                    if (tries === 1) {
                        throw new RetryWork();
                    }
                }
            );
            await recorder.idle();

            expect(tries).toBe(2);
            const event = {
                accountId: player.accountId,
                sessionIds: [sessionIdOf(player)],
                reason: "deletion",
            };
            expect(recorder.delivered).toEqual([event]);
            expect(recorder.committed).toEqual([event]);
            expect(await reasonsOf(player)).toEqual(["deletion"]);
        });

        it("reaches no after-commit work when a listener after it fails", async () => {
            const player = await createAccount(await startApp(recordingBus()));
            const recorder = recordingBus();
            recorder.bus.listen("account.sessions-revoked", () => {
                throw new Error("a listener fails");
            });

            const failing = revoke(recorder, {
                accountId: player.accountId,
                sessionIds: [sessionIdOf(player)],
                reason: "ban",
            });

            await expect(failing).rejects.toThrow("a listener fails");
            await recorder.idle();
            expect(recorder.committed).toEqual([]);
            expect(await reasonsOf(player)).toEqual([null]);
        });
    });
});
