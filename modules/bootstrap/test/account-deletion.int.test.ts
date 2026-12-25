import { randomBytes, randomUUID } from "node:crypto";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { connect as connectSocket } from "node:net";
import { join } from "node:path";

import {
    DomainEventBus,
    type ChatPage,
    type ChatThreadsPage,
    type SessionsRevoked,
} from "@4x-engine/application";
import { chatChannelKey, joinAlliance, type ChatChannel } from "@4x-engine/core";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack, type AppConfig } from "../src/app.js";
import { copyFixturePack } from "./content-packs.js";
import { behindBaseLock, expectRowLockWaiters } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const START = new Date("2026-01-01T00:00:00Z");

const DAY_MS = 24 * 60 * 60 * 1000;

/** START and the default grace of 14 days. */
const DELETES_AT = new Date(START.getTime() + 14 * DAY_MS);

/** When maintenance may carry out a deletion of DELETES_AT: once servers' clocks agree it's due. */
const DUE = new Date(DELETES_AT.getTime() + 5000);

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "Ops Alice" };

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;
let contentPackDir: string;

beforeAll(async () => {
    postgres = await startPostgres();
    // The fixture, with chat, renames, and room for reinforcements.
    contentPackDir = await copyFixturePack();
    const basePath = join(contentPackDir, "base.json");
    const settings = JSON.parse(await readFile(basePath, "utf8"));
    await writeFile(
        basePath,
        JSON.stringify({
            ...settings,
            grants: { marches: 2, marchSize: 5, garrisonCapacity: 6, rename: 1 },
        })
    );
    await writeFile(
        join(contentPackDir, "chat.json"),
        JSON.stringify({ world: {}, alliance: {}, direct: {} })
    );
    await writeFile(
        join(contentPackDir, "notifications.json"),
        JSON.stringify({ triggers: { "job.done": {} } })
    );
    await writeFile(
        join(contentPackDir, "products.json"),
        JSON.stringify([{ id: "starter.pack", reward: { resources: { alpha: 100 } } }])
    );
}, 120_000);

afterAll(async () => {
    await rm(contentPackDir, { recursive: true, force: true });
    await postgres?.stop();
});

beforeEach(async () => {
    now = START;
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/**
 * A bus that records each `account.sessions-revoked`, and holds the transaction that publishes
 * the next one with `deletion` open, before it commits, once `hold` has a gate in it.
 */
function recordingBus() {
    const bus = new DomainEventBus(() => {});
    const revoked: Array<SessionsRevoked> = [];
    const disbanded: Array<string> = [];
    let held: { reached: PromiseWithResolvers<void>; gate: PromiseWithResolvers<void> } | null =
        null;
    bus.listen("account.sessions-revoked", async ({ payload }) => {
        revoked.push(payload);
        const current = held;
        if (payload.reason === "deletion" && current) {
            held = null;
            current.reached.resolve();
            await current.gate.promise;
        }
    });
    bus.listen("alliance.disbanded", ({ payload }) => {
        disbanded.push(payload.allianceId);
    });

    return {
        bus,
        revoked,
        disbanded,
        /** Holds the next deletion until `release`; `inside` resolves once it waits. */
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
    const accounts = await database.select().from(schema.accounts);
    return accounts.find((row) => row.id === accountId);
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

const prune = (app: FastifyInstance) =>
    app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

/** Runs maintenance on `app` and returns what it did to deletions. */
async function deleteDue(app: FastifyInstance) {
    const answer = await prune(app);
    expect(answer.statusCode, answer.body).toBe(200);
    const { deletedAccounts, failedAccountDeletions } = answer.json();
    return { deletedAccounts, failedAccountDeletions };
}

type Device = Awaited<ReturnType<typeof device>>;

/** Founds a base of the device's account, in the world given or the newest one. */
async function found(app: FastifyInstance, player: Device, worldId?: string) {
    const answer = await app.inject({
        method: "POST",
        url: "/bases",
        headers: player.headers,
        payload: worldId ? { worldId } : {},
    });
    expect(answer.statusCode, answer.body).toBe(201);
    return answer.json<{ id: string }>().id;
}

const rename = (app: FastifyInstance, player: Device, baseId: string, name: string) =>
    app.inject({
        method: "PATCH",
        url: `/bases/${baseId}/profile`,
        headers: player.headers,
        payload: { name },
    });

const post = (app: FastifyInstance, player: Device, baseId: string, kind: string) =>
    app.inject({
        method: "POST",
        url: `/bases/${baseId}/chat/${kind}/messages`,
        headers: player.headers,
        payload: { text: "hello" },
    });

/** Founds an alliance of the leader's base, and takes each member's base in. */
async function ally(
    app: FastifyInstance,
    leader: { player: Device; baseId: string },
    ...members: Array<{ player: Device; baseId: string }>
) {
    const created = await app.inject({
        method: "POST",
        url: `/bases/${leader.baseId}/alliance`,
        headers: leader.player.headers,
        payload: { name: `allies-${leader.baseId}` },
    });
    expect(created.statusCode, created.body).toBe(201);
    const allianceId = created.json<{ id: string }>().id;
    for (const member of members) {
        await requestToJoin(app, member, allianceId);
        const approved = await app.inject({
            method: "POST",
            url: `/bases/${leader.baseId}/alliance/approve`,
            headers: leader.player.headers,
            payload: { baseId: member.baseId },
        });
        expect(approved.statusCode, approved.body).toBe(200);
    }
    return allianceId;
}

async function requestToJoin(
    app: FastifyInstance,
    { player, baseId }: { player: Device; baseId: string },
    allianceId: string
) {
    const requested = await app.inject({
        method: "POST",
        url: `/bases/${baseId}/alliance/request`,
        headers: player.headers,
        payload: { allianceId },
    });
    expect(requested.statusCode, requested.body).toBe(200);
}

/** A player who asked for a deletion and signed in again during the wait: a session to end. */
async function waitingPlayer(app: FastifyInstance, subject: string) {
    const first = await device(app, subject);
    await askToDelete(app, first.headers);
    return device(app, subject);
}

const registerPhone = (app: FastifyInstance, player: Device, deviceId: string) =>
    app.inject({
        method: "PUT",
        url: `/accounts/me/devices/${deviceId}`,
        headers: player.headers,
        payload: { platform: "ios", token: `token-of-${deviceId}` },
    });

const turnOffJobPushes = (app: FastifyInstance, player: Device, baseId: string) =>
    app.inject({
        method: "PUT",
        url: `/bases/${baseId}/notification-settings`,
        headers: player.headers,
        payload: { disabled: ["job.done"] },
    });

const fallbackName = (baseId: string) => `Base-${baseId.slice(0, 8)}`;

describe("carrying a deletion out", () => {
    it("waits for the date, then deletes once what signs in, and keeps the base", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const baseId = await found(app, player);
        expect((await rename(app, player, baseId, "Rivertown")).statusCode).toBe(200);
        expect((await post(app, player, baseId, "world")).statusCode).toBe(201);
        await askToDelete(app, player.headers);
        const waiting = await device(app, "player");
        const baseBefore = (await database.select().from(schema.bases)).find(
            (row) => row.id === baseId
        )!;

        now = new Date(DUE.getTime() - 1);
        expect(await deleteDue(app)).toEqual({ deletedAccounts: 0, failedAccountDeletions: 0 });
        expect((await me(app, waiting.headers)).statusCode).toBe(200);
        expect(await database.select().from(schema.accountIdentities)).toHaveLength(1);

        now = DUE;
        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await deleteDue(app)).toEqual({ deletedAccounts: 0, failedAccountDeletions: 0 });

        expect(await database.select().from(schema.accountIdentities)).toEqual([]);
        expect(await database.select().from(schema.sessions)).toEqual([]);
        expect(await database.select().from(schema.spentRefreshTokens)).toEqual([]);
        expect(await database.select().from(schema.baseProfileHistory)).toEqual([]);
        expect((await accountRow(player.accountId))!.deletedAt).toEqual(DUE);
        const base = (await database.select().from(schema.bases)).find((row) => row.id === baseId)!;
        expect(base).toMatchObject({
            accountId: player.accountId,
            name: fallbackName(baseId),
            mapWorldId: baseBefore.mapWorldId,
            x: baseBefore.x,
            y: baseBefore.y,
        });
        expect(
            (await database.select().from(schema.chatMessages)).map(({ author }) => author.name)
        ).toEqual([fallbackName(baseId)]);
        expect((await lookUp(app, player.accountId)).json().deletion).toMatchObject({
            deletedAt: DUE.toISOString(),
        });

        // No token of it works, and its identity starts a new account.
        expect((await me(app, waiting.headers)).json().error).toBe("UNAUTHORIZED");
        expect((await refresh(app, waiting.refreshToken)).json().error).toBe(
            "INVALID_REFRESH_TOKEN"
        );
        const fresh = await signIn(app, "player");
        expect(fresh.statusCode).toBe(201);
        expect(fresh.json().accountId).not.toBe(player.accountId);
        expect(fresh.json()).not.toHaveProperty("pendingDeletion");
    });

    it("ends the sessions of the wait with the event first", async () => {
        const recorder = recordingBus();
        const app = await startApp({ domainEvents: recorder.bus });
        const waiting = await waitingPlayer(app, "player");
        now = DUE;

        await deleteDue(app);

        expect(recorder.revoked.at(-1)).toEqual({
            accountId: waiting.accountId,
            sessionIds: [waiting.refreshToken.split(".")[0]],
            reason: "deletion",
        });
    });

    it("deletes the push devices and the notification settings, and nobody else's", async () => {
        const app = await startApp();
        const player = await waitingPlayer(app, "player");
        const other = await device(app, "other");
        const baseIds = [await found(app, player), await found(app, other)];
        for (const [index, owner] of [player, other].entries()) {
            expect((await registerPhone(app, owner, `phone-${index}`)).statusCode).toBe(200);
            const settings = await turnOffJobPushes(app, owner, baseIds[index]);
            expect(settings.statusCode, settings.body).toBe(200);
        }

        now = DUE;
        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });

        expect(await database.select().from(schema.notificationDevices)).toMatchObject([
            { accountId: other.accountId },
        ]);
        expect(await database.select().from(schema.notificationSettings)).toMatchObject([
            { baseId: baseIds[1] },
        ]);
    });

    it("deletes the commanders of its bases, and nobody else's", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const other = await device(app, "other");
        const baseIds = [await found(app, player), await found(app, other)];
        await database.insert(schema.baseCommanders).values(
            baseIds.flatMap((baseId) =>
                ["warden", "beetle"].map((commanderId) => ({
                    baseId,
                    commanderId,
                    unlockedAt: START,
                }))
            )
        );
        await askToDelete(app, player.headers);

        now = DUE;
        expect(await deleteDue(app)).toMatchObject({ deletedAccounts: 1 });

        const left = await database.select().from(schema.baseCommanders);
        expect(left.map(({ baseId }) => baseId)).toEqual([baseIds[1], baseIds[1]]);
    });

    it("keeps the receipts and the account's row", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const baseId = await found(app, player);
        await database.insert(schema.receipts).values({
            provider: "fake",
            transactionId: "t-1",
            status: "granted",
            productId: "gems",
            accountId: player.accountId,
            baseId,
            grantedAt: START,
            countedAt: START,
            amounts: {},
            items: {},
            eventPoints: [],
            questProgress: [],
        });
        await askToDelete(app, player.headers);
        now = DUE;

        await deleteDue(app);

        expect(await database.select().from(schema.receipts)).toEqual([
            expect.objectContaining({
                accountId: player.accountId,
                transactionId: "t-1",
                // A row from before the column, as this one without it, is a real purchase.
                environment: "production",
            }),
        ]);
        expect(await accountRow(player.accountId)).toBeDefined();
    });

    it("with no grace days happens at the next pass", async () => {
        const app = await startApp({ accountDeletionGraceDays: 0 });
        const player = await device(app, "player");
        await askToDelete(app, player.headers);
        now = new Date(START.getTime() + 5000);

        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
    });

    it("of a banned account happens all the same, and a new account isn't banned", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        await app.inject({
            method: "POST",
            url: `/admin/accounts/${player.accountId}/ban`,
            headers: ADMIN,
            payload: { reasonCode: "spam", note: "names the player" },
        });
        await deleteAsOperator(app, player.accountId);
        now = DUE;

        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });

        expect((await signIn(app, "player")).statusCode).toBe(201);
        // The ban stays as the old account's history.
        expect(await database.select().from(schema.accountBans)).toHaveLength(1);
    });
});

const threadKey = (baseIds: ReadonlyArray<string>) => `direct:${baseIds.toSorted().join(":")}`;

/** The keys of the threads that are still there; fails when another one left rows behind. */
async function threadsLeft(): Promise<Array<string>> {
    const channels = await database.select().from(schema.chatChannels);
    const keys = channels.map(({ key }) => key).toSorted();
    for (const table of [schema.chatMessages, schema.chatPosters]) {
        const rows = await database.select({ key: table.channelKey }).from(table);
        expect([...new Set(rows.map(({ key }) => key))].toSorted()).toEqual(keys);
    }
    return keys;
}

describe("the direct threads of a deleted account's base", () => {
    it("stay readable for the other base, under the fallback name, and take no more posts", async () => {
        const app = await startApp();
        const [player, other] = [await device(app, "player"), await device(app, "other")];
        const [baseId, otherId] = [await found(app, player), await found(app, other)];
        expect((await rename(app, player, baseId, "Rivertown")).statusCode).toBe(200);
        expect((await post(app, player, baseId, `direct/${otherId}`)).statusCode).toBe(201);
        await askToDelete(app, player.headers);

        // While the deletion waits, the base is as it was.
        expect((await post(app, other, otherId, `direct/${baseId}`)).statusCode).toBe(201);
        now = DELETES_AT;
        expect((await post(app, other, otherId, `direct/${baseId}`)).json().error).toBe(
            "CANNOT_MESSAGE"
        );
        now = DUE;
        expect(await deleteDue(app)).toMatchObject({ deletedAccounts: 1 });

        const refused = await post(app, other, otherId, `direct/${baseId}`);
        expect({ status: refused.statusCode, error: refused.json().error }).toEqual({
            status: 409,
            error: "CANNOT_MESSAGE",
        });
        const thread = await app.inject({
            method: "GET",
            url: `/bases/${otherId}/chat/direct/${baseId}/messages`,
            headers: other.headers,
        });
        const { messages } = thread.json<ChatPage>();
        expect(
            messages.map(({ author, authorBaseId, text }) => [authorBaseId, author.name, text])
        ).toEqual([
            [baseId, fallbackName(baseId), "hello"],
            [otherId, fallbackName(otherId), "hello"],
        ]);
        const list = await app.inject({
            method: "GET",
            url: `/bases/${otherId}/chat/direct`,
            headers: other.headers,
        });
        expect(list.json<ChatThreadsPage>().threads).toEqual([
            {
                otherBaseId: baseId,
                profile: expect.objectContaining({ baseId, name: fallbackName(baseId) }),
                lastSeq: 2,
                lastMessage: expect.objectContaining({ authorBaseId: otherId }),
                unread: 1,
            },
        ]);
    });

    it("take posts again when the deletion is taken back after its date", async () => {
        const app = await startApp();
        const [player, other] = [await device(app, "player"), await device(app, "other")];
        const [baseId, otherId] = [await found(app, player), await found(app, other)];
        await askToDelete(app, player.headers);
        now = DUE;
        const back = await device(app, "player");
        expect((await post(app, other, otherId, `direct/${baseId}`)).statusCode).toBe(409);

        const cancelled = await app.inject({
            method: "DELETE",
            url: "/accounts/me/deletion",
            headers: back.headers,
        });
        expect(cancelled.statusCode).toBe(204);
        expect((await post(app, other, otherId, `direct/${baseId}`)).statusCode).toBe(201);
    });

    it("don't keep a deletion waiting: once its date has come, only for posts before it", async () => {
        const app = await startApp();
        const [player, other] = [await device(app, "player"), await device(app, "other")];
        const [baseId, otherId] = [await found(app, player), await found(app, other)];
        await askToDelete(app, player.headers);
        now = DUE;

        // The lock of a post that began before the date, and still runs.
        const early = await database.$client.connect();
        onTestFinished(() => early.release());
        await early.query("begin");
        await early.query("select id from accounts where id = $1 for key share", [
            player.accountId,
        ]);
        const deleted = deleteDue(app);
        await expectSessions(
            database,
            `wait_event_type = 'Lock' and query like '%from "accounts"%for update'`,
            1
        );

        // A later one would pass the waiting deletion: it gets its answer and takes no lock.
        const late = await post(app, other, otherId, `direct/${baseId}`);
        expect({ status: late.statusCode, error: late.json().error }).toEqual({
            status: 409,
            error: "CANNOT_MESSAGE",
        });
        await early.query("rollback");
        expect(await deleted).toMatchObject({ deletedAccounts: 1 });
    });

    it.each([
        ["lower", "higher"],
        ["higher", "lower"],
    ])("go when the other account is deleted too, first the %s base's", async (...order) => {
        const app = await startApp();
        const players = [];
        for (const subject of ["one", "two"]) {
            const player = await device(app, subject);
            players.push({ player, baseId: await found(app, player) });
        }
        const [lower, higher] = players.toSorted((a, b) => (a.baseId < b.baseId ? -1 : 1));
        const [first, second] = order.map((name) => (name === "lower" ? lower : higher));
        const other = await device(app, "other");
        const otherId = await found(app, other);
        for (const [{ player, baseId }, to] of [
            [first, second.baseId],
            [second, first.baseId],
            [first, otherId],
            [second, otherId],
        ] as const) {
            expect((await post(app, player, baseId, `direct/${to}`)).statusCode).toBe(201);
        }
        await askToDelete(app, first.player.headers);
        now = DUE;

        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await threadsLeft()).toEqual(
            [
                [first.baseId, second.baseId],
                [first.baseId, otherId],
                [second.baseId, otherId],
            ]
                .map(threadKey)
                .toSorted()
        );
        const again = await device(app, second === players[0] ? "one" : "two");
        const read = await app.inject({
            url: `/bases/${second.baseId}/chat/direct/${first.baseId}/messages`,
            headers: again.headers,
        });
        expect(read.json<ChatPage>().messages).toHaveLength(2);

        await askToDelete(app, again.headers);
        now = new Date(DUE.getTime() + 15 * DAY_MS);
        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        // The threads with the player who is still there stay.
        const kept = [
            [first.baseId, otherId],
            [second.baseId, otherId],
        ];
        expect(await threadsLeft()).toEqual(kept.map(threadKey).toSorted());
    });

    it("between two bases of the account go with it", async () => {
        const app = await startApp();
        await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
        const player = await device(app, "player");
        const baseIds: Array<string> = [];
        for (const { id } of await database.select().from(schema.worlds)) {
            baseIds.push(await found(app, player, id));
        }
        // No route makes such a thread today: an account has one base in a world.
        const [lower, higher] = baseIds.toSorted();
        const channel: ChatChannel = { kind: "direct", baseIds: [lower, higher] };
        await new PgUnitOfWork(database).run(async ({ chat }) => {
            await chat.insert({
                id: randomUUID(),
                channelKey: chatChannelKey(channel),
                seq: await chat.advance(channel, now),
                kind: "text",
                authorBaseId: lower,
                author: { name: "Rivertown", avatar: "basic", frame: null, allianceTag: null },
                text: "hello",
                postedAt: now,
            });
        });
        await askToDelete(app, player.headers);
        now = DUE;

        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await threadsLeft()).toEqual([]);
    });
});

const mark = (
    app: FastifyInstance,
    player: Device,
    baseId: string,
    seq: number,
    kind: "world" | `direct/${string}` = "world"
) =>
    app.inject({
        method: "POST",
        url: `/bases/${baseId}/chat/${kind}/read`,
        headers: player.headers,
        payload: { seq },
    });

/** The bases that have a mark of what they have read in any channel. */
async function markedBases(): Promise<Array<string>> {
    const { baseId } = schema.chatReads;
    return (await database.selectDistinct({ baseId }).from(schema.chatReads)).map(
        (row) => row.baseId
    );
}

/** Two players with a base each, the first with a mark at 1 of 2 messages, and due. */
async function reader(app: FastifyInstance) {
    const [player, other] = [await device(app, "player"), await device(app, "other")];
    const [baseId, otherId] = [await found(app, player), await found(app, other)];
    for (const [author, authorId] of [
        [player, baseId],
        [other, otherId],
    ] as const) {
        expect((await post(app, author, authorId, "world")).statusCode).toBe(201);
    }
    expect((await mark(app, player, baseId, 1)).statusCode).toBe(200);
    expect((await mark(app, other, otherId, 2)).statusCode).toBe(200);
    await askToDelete(app, player.headers);
    now = DUE;
    return { player: await device(app, "player"), baseId, otherId };
}

describe("what a deleted account's bases have read in chat", () => {
    it("goes with it, and nobody else's does", async () => {
        const app = await startApp();
        const { player, baseId, otherId } = await reader(app);
        expect((await markedBases()).toSorted()).toEqual([baseId, otherId].toSorted());

        // Due, it marks nothing any more, so that marks can't hold up the deletion.
        const late = await mark(app, player, baseId, 2);
        expect(late.json()).toMatchObject({ lastSeq: 2, unread: 1 });

        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await markedBases()).toEqual([otherId]);
    });

    it("goes in its direct threads too, where the other's stays until the thread goes", async () => {
        const app = await startApp();
        const [player, other] = [await device(app, "player"), await device(app, "other")];
        const [baseId, otherId] = [await found(app, player), await found(app, other)];
        expect((await post(app, player, baseId, `direct/${otherId}`)).statusCode).toBe(201);
        expect((await post(app, other, otherId, `direct/${baseId}`)).statusCode).toBe(201);
        expect((await mark(app, player, baseId, 2, `direct/${otherId}`)).statusCode).toBe(200);
        expect((await mark(app, other, otherId, 1, `direct/${baseId}`)).statusCode).toBe(200);
        await askToDelete(app, player.headers);
        now = DUE;

        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await markedBases()).toEqual([otherId]);
        const again = await device(app, "other");
        const read = await mark(app, again, otherId, 1, `direct/${baseId}`);
        expect(read.json()).toMatchObject({ lastSeq: 2, unread: 0 });

        await database.execute(`update accounts set deletion_requested_at = created_at,
            deletes_at = created_at where id = '${again.accountId}'`);
        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await markedBases()).toEqual([]);
        expect(await threadsLeft()).toEqual([]);
    });

    it("goes also when a mark is in progress, or waits for the deletion", async () => {
        const recorder = recordingBus();
        const behind = START;
        const [one, other] = [
            await startApp({ domainEvents: recorder.bus }),
            // Its clock is behind, so that it still marks when the deletion is due.
            await startApp({ clock: { now: () => behind } }),
        ];
        const { player, baseId, otherId } = await reader(one);

        const holder = await database.$client.connect();
        onTestFinished(() => holder.release());
        await holder.query("begin");
        await holder.query("select 1 from chat_reads where base_id = $1 for update", [baseId]);
        const early = mark(other, player, baseId, 2);
        const waiting = (query: string) =>
            expectSessions(database, `wait_event_type = 'Lock' and query like '${query}'`, 1);
        await waiting('update "chat_reads"%');
        const held = recorder.hold();
        const deleting = deleteDue(one);
        await waiting('%from "accounts"%for update');
        await holder.query("rollback");
        expect((await early).statusCode).toBe(200);

        // The deletion has deleted the marks, and commits only after the next one waits for it.
        await held.inside;
        const late = mark(other, player, baseId, 2);
        await waiting('%from "accounts"%for key share');
        held.release();

        expect(await deleting).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect((await late).json()).toMatchObject(revokedByDeletion);
        expect(await markedBases()).toEqual([otherId]);
    });

    it("goes when two deletions at once disband alliances the other one's base was in", async () => {
        /** Both stop here, with the marks of their bases deleted, before a channel goes. */
        let reached = 0;
        const gate = Promise.withResolvers<void>();
        const gatedBus = () => {
            const bus = new DomainEventBus(() => {});
            bus.listen("alliance.disbanded", async () => {
                reached += 1;
                await gate.promise;
            });
            return bus;
        };
        const apps = [
            await startApp({ domainEvents: gatedBus() }),
            await startApp({ domainEvents: gatedBus() }),
        ];
        const players = [];
        for (const subject of ["one", "two"]) {
            const player = await device(apps[0], subject);
            const baseId = await found(apps[0], player);
            const allianceId = await ally(apps[0], { player, baseId });
            expect((await post(apps[0], player, baseId, "alliance")).statusCode).toBe(201);
            players.push({ player, baseId, key: `alliance:${allianceId}` });
        }
        // Each base has a mark in both channels, as one that was a member of the other before.
        await database
            .insert(schema.chatReads)
            .values(
                players.flatMap(({ baseId }) =>
                    players.map(({ key }) => ({ channelKey: key, baseId, readSeq: 1 }))
                )
            );

        const passes = [];
        // Each server's pass takes the other account, since it was due first by then.
        for (const [index, { player }] of players.entries()) {
            const date = `timestamptz '${START.toISOString()}' - interval '${index + 1} days'`;
            await database.execute(`update accounts set deletion_requested_at = ${date},
                deletes_at = ${date} where id = '${player.accountId}'`);
            now = DUE;
            passes.push(deleteDue(apps[index]));
            const waiting = `wait_event_type = 'Lock' and query like '%"chat_reads"%'`;
            await expect
                .poll(async () => {
                    const { rows } = await database.execute<{ count: number }>(`
                        select count(*)::int as count from pg_stat_activity
                        where datname = current_database() and ${waiting}
                    `);
                    return reached + rows[0].count;
                }, WAIT)
                .toBe(index + 1);
        }
        gate.resolve();

        const counts = await Promise.all(passes);
        expect(counts.map(({ failedAccountDeletions }) => failedAccountDeletions)).toEqual([0, 0]);
        expect(await markedBases()).toEqual([]);
        expect(await database.select().from(schema.chatChannels)).toEqual([]);
    });

    it("locks the marks by channel key, whatever order they were made in", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const baseId = await found(app, player);
        const keys = ["alliance:1", "alliance:2", "alliance:3"];
        for (const key of keys.toReversed()) {
            await database.execute(`
                insert into chat_channels (key, kind, last_seq, last_posted_at)
                    values ('${key}', 'alliance', 1, now());
                insert into chat_reads values ('${key}', '${baseId}', 1);
            `);
        }
        await askToDelete(app, player.headers);
        now = DUE;

        // It waits for the second mark, with the first locked and the third still free.
        const holder = await database.$client.connect();
        onTestFinished(() => holder.release());
        await holder.query("begin");
        await holder.query("select 1 from chat_reads where channel_key = $1 for update", [keys[1]]);
        const deleting = deleteDue(app);
        const waiting = `wait_event_type = 'Lock' and query like '%"chat_reads"%'`;
        await expectSessions(database, waiting, 1);
        const { rows } = await database.execute<{ key: string }>(
            "select channel_key as key from chat_reads for update skip locked"
        );
        await holder.query("rollback");

        expect(rows).toEqual([{ key: keys[2] }]);
        expect(await deleting).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await markedBases()).toEqual([]);
    });

    it("holds no mark of a channel it deletes while a first mark there is in progress", async () => {
        const app = await startApp();
        const [player, other] = [await device(app, "player"), await device(app, "other")];
        const [baseId, otherId] = [await found(app, player), await found(app, other)];
        const channelKey = `alliance:${await ally(app, { player, baseId })}`;
        expect((await post(app, player, baseId, "alliance")).statusCode).toBe(201);
        // The other base was a member once.
        await database.insert(schema.chatReads).values({ channelKey, baseId: otherId, readSeq: 1 });
        await askToDelete(app, player.headers);
        now = DUE;

        // A first mark locks the channel, then its own row, so the deletion must do the same.
        const holder = await database.$client.connect();
        onTestFinished(() => holder.release());
        await holder.query("begin");
        await holder.query("select 1 from chat_channels where key = $1 for key share", [
            channelKey,
        ]);
        const deleting = deleteDue(app);
        const waiting = `wait_event_type = 'Lock' and query like '%"chat_channels"%'`;
        await expectSessions(database, waiting, 1);
        const { rows } = await database.execute<{ id: string }>(
            "select base_id as id from chat_reads for update skip locked"
        );
        await holder.query("rollback");

        expect(rows).toEqual([{ id: otherId }]);
        expect(await deleting).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await markedBases()).toEqual([]);
    });
});

describe("the alliances of a deleted account's bases", () => {
    it("pass a leader's on by the rules of a leave, and send its reinforcements home", async () => {
        const recorder = recordingBus();
        const app = await startApp({ domainEvents: recorder.bus });
        const player = await device(app, "player");
        const member = await device(app, "member");
        const leader = { player, baseId: await found(app, player) };
        const other = { player: member, baseId: await found(app, member) };
        const allianceId = await ally(app, leader, other);
        await database.execute(
            `update bases set units = '{"unit-a": 10}' where id = '${leader.baseId}'`
        );
        const sent = await app.inject({
            method: "POST",
            url: `/bases/${leader.baseId}/reinforcements`,
            headers: player.headers,
            payload: { baseId: other.baseId, army: { "unit-a": 3 } },
        });
        expect(sent.statusCode, sent.body).toBe(201);
        await askToDelete(app, player.headers);
        now = DUE;

        await deleteDue(app);

        const alliance = await app.inject({
            url: `/alliances/${allianceId}`,
            headers: member.headers,
        });
        expect(alliance.json()).toMatchObject({
            leaderBaseId: other.baseId,
            members: [expect.objectContaining({ baseId: other.baseId })],
        });
        expect(alliance.json().members).toHaveLength(1);
        expect(await database.select().from(schema.reinforcements)).toEqual([
            expect.objectContaining({ senderBaseId: leader.baseId, recalledAt: DUE }),
        ]);
        expect(recorder.disbanded).toEqual([]);
    });

    it("disband a sole member's, and drop a request to join", async () => {
        const recorder = recordingBus();
        const app = await startApp({ domainEvents: recorder.bus });
        const player = await device(app, "player");
        const stranger = await device(app, "stranger");
        const own = { player, baseId: await found(app, player) };
        const theirs = { player: stranger, baseId: await found(app, stranger) };
        const allianceId = await ally(app, own);
        const otherAlliance = await ally(app, theirs);
        const joining = await device(app, "joining");
        const joiner = { player: joining, baseId: await found(app, joining) };
        await requestToJoin(app, joiner, otherAlliance);
        await askToDelete(app, player.headers);
        await askToDelete(app, joining.headers);
        now = DUE;

        expect(await deleteDue(app)).toEqual({ deletedAccounts: 2, failedAccountDeletions: 0 });

        expect(recorder.disbanded).toEqual([allianceId]);
        expect(await database.select().from(schema.allianceJoinRequests)).toEqual([]);
        expect((await database.select().from(schema.alliances)).map(({ id }) => id)).toEqual([
            otherAlliance,
        ]);
    });

    it("in two worlds are left by both bases, which get their fallback names", async () => {
        const app = await startApp();
        const opened = await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
        expect(opened.statusCode).toBe(201);
        const worlds = (await database.select().from(schema.worlds)).map(({ id }) => id);
        const player = await device(app, "player");
        const friends = await Promise.all(worlds.map((_, index) => device(app, `friend-${index}`)));
        const pairs = [];
        for (const [index, worldId] of worlds.entries()) {
            const own = { player, baseId: await found(app, player, worldId) };
            const friend = {
                player: friends[index],
                baseId: await found(app, friends[index], worldId),
            };
            expect((await rename(app, player, own.baseId, `Town ${index}`)).statusCode).toBe(200);
            // The player leads in the first world, and is a member in the second.
            const allianceId =
                index === 0 ? await ally(app, own, friend) : await ally(app, friend, own);
            pairs.push({ own, friend, allianceId });
        }
        await askToDelete(app, player.headers);
        now = DUE;

        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });

        const memberships = await database.select().from(schema.allianceMemberships);
        for (const { own, friend, allianceId } of pairs) {
            expect(memberships.filter((row) => row.leftAt === null)).toContainEqual(
                expect.objectContaining({ baseId: friend.baseId, allianceId })
            );
            expect(
                memberships.some((row) => row.baseId === own.baseId && row.leftAt === null)
            ).toBe(false);
            const alliance = (await database.select().from(schema.alliances)).find(
                (row) => row.id === allianceId
            )!;
            expect(alliance.leaderBaseId).toBe(friend.baseId);
            const base = (await database.select().from(schema.bases)).find(
                (row) => row.id === own.baseId
            )!;
            expect(base.name).toBe(fallbackName(own.baseId));
        }
    });

    it("takes along a base that joins an alliance while the pass waits for it", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const leader = await device(app, "leader");
        const own = { player, baseId: await found(app, player) };
        const theirs = { player: leader, baseId: await found(app, leader) };
        const allianceId = await ally(app, theirs);
        await requestToJoin(app, own, allianceId);
        await askToDelete(app, player.headers);
        now = DUE;

        // The pass found the base in no alliance; it joins one before the pass has its lock.
        const [deleted] = await behindBaseLock(
            database,
            own.baseId,
            () => [deleteDue(app)],
            async (_bases, { alliances }) => {
                const alliance = (await alliances.findByIdForUpdate(allianceId))!;
                const pack = loadContentPack(contentPackDir);
                await alliances.update(joinAlliance(pack, alliance, own.baseId, now), now);
                await alliances.deleteRequest(own.baseId);
            }
        );

        expect(deleted).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        const memberships = await database.select().from(schema.allianceMemberships);
        expect(memberships.filter(({ leftAt }) => leftAt === null)).toEqual([
            expect.objectContaining({ baseId: theirs.baseId }),
        ]);
    });
});

describe("a pass", () => {
    it("that fails for one account goes on with the others, and finishes it next time", async () => {
        const app = await startApp();
        const failing = await device(app, "failing");
        const other = await device(app, "other");
        const failingBase = await found(app, failing);
        expect((await rename(app, failing, failingBase, "Rivertown")).statusCode).toBe(200);
        await askToDelete(app, failing.headers);
        await askToDelete(app, other.headers);
        // The last step of the failing account's deletion fails, after its others.
        await database.execute(`
            create function fail_deletion() returns trigger language plpgsql as $$ begin
                raise exception 'deletion fails';
            end $$;
            create trigger fail_deletion before update of deleted_at on accounts
                for each row when (new.id = '${failing.accountId}')
                execute function fail_deletion();
        `);
        now = DUE;

        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 1 });
        // Nothing of the failing one changed.
        const base = (await database.select().from(schema.bases)).find(
            (row) => row.id === failingBase
        )!;
        expect(base.name).toBe("Rivertown");
        expect(
            (await database.select().from(schema.accountIdentities)).map(
                ({ accountId }) => accountId
            )
        ).toEqual([failing.accountId]);
        expect((await accountRow(failing.accountId))!.deletedAt).toBeNull();

        await database.execute("drop trigger fail_deletion on accounts");
        expect(await deleteDue(app)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await database.select().from(schema.accountIdentities)).toEqual([]);
    });

    it("has the long limits of maintenance for an account with many chat messages", async () => {
        const app = await startApp();
        const player = await device(app, "player");
        const baseId = await found(app, player);
        expect((await post(app, player, baseId, "world")).statusCode).toBe(201);
        await askToDelete(app, player.headers);
        // As when there are hundreds of thousands of them to rename.
        await database.execute(`
            create function slow_rename() returns trigger language plpgsql as $$ begin
                perform pg_sleep(3);
                return new;
            end $$;
            create trigger slow_rename before update of author on chat_messages
                for each row execute function slow_rename();
        `);
        now = DUE;

        const limited = await startApp({ databaseLimits: { queryMs: 2000 } });
        expect(await deleteDue(limited)).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
    });

    it("on two servers at once deletes once", async () => {
        const recorder = recordingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const waiting = await waitingPlayer(one, "player");
        await found(one, waiting);
        now = DUE;
        const held = recorder.hold();

        const first = deleteDue(one);
        await held.inside;
        const second = deleteDue(other);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        expect([await first, await second]).toEqual([
            { deletedAccounts: 1, failedAccountDeletions: 0 },
            { deletedAccounts: 0, failedAccountDeletions: 0 },
        ]);
        expect(recorder.revoked.filter(({ reason }) => reason === "deletion")).toHaveLength(2);
    });
});

describe("at the same moment as the pass, on two servers", () => {
    it("a receipt that waits for the pass is refused, and grants nothing", async () => {
        const [one, other] = [await startApp(), await startApp({ receiptsFake: true })];
        const waiting = await waitingPlayer(other, "player");
        const baseId = await found(other, waiting);
        now = DUE;

        // The pass and then the receipt wait for the base's row; the pass asked first.
        const [passing, granting] = await database.transaction(async (transaction) => {
            await transaction.execute(`select id from bases where id = '${baseId}' for update`);
            const pass = deleteDue(one);
            await expectRowLockWaiters(database, "bases", 1);
            const receipt = other.inject({
                method: "POST",
                url: `/bases/${baseId}/receipts`,
                headers: waiting.headers,
                payload: {
                    provider: "fake",
                    receipt: { transactionId: "order-1", productId: "starter.pack" },
                },
            });
            await expectRowLockWaiters(database, "bases", 2);
            return [pass, receipt];
        });

        expect(await passing).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect((await granting).json()).toMatchObject(revokedByDeletion);
        expect(await database.select().from(schema.receipts)).toEqual([]);
    });

    it("a cancel that got the account first wins, and the pass deletes nothing", async () => {
        const [one, other] = [await startApp(), await startApp()];
        const waiting = await waitingPlayer(other, "player");
        const baseId = await found(other, waiting);
        now = DUE;

        // Both wait for the account's row; the cancel asked for it first.
        const [cancelling, passing] = await database.transaction(async (transaction) => {
            await transaction.execute(
                `select id from accounts where id = '${waiting.accountId}' for no key update`
            );
            const cancel = takeBack(other, waiting.headers);
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            const pass = deleteDue(one);
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            return [cancel, pass];
        });

        expect((await cancelling).statusCode).toBe(204);
        expect(await passing).toEqual({ deletedAccounts: 0, failedAccountDeletions: 0 });
        expect(await accountRow(waiting.accountId)).toMatchObject({
            deletesAt: null,
            deletedAt: null,
        });
        expect((await database.select().from(schema.bases))[0]).toMatchObject({
            id: baseId,
            accountId: waiting.accountId,
        });
        expect((await me(other, waiting.headers)).statusCode).toBe(200);
        expect(await deleteDue(one)).toEqual({ deletedAccounts: 0, failedAccountDeletions: 0 });
    });

    it("a cancel that comes while the pass commits waits, and finds it carried out", async () => {
        const recorder = recordingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const waiting = await waitingPlayer(other, "player");
        now = DUE;
        const held = recorder.hold();

        const passing = deleteDue(one);
        await held.inside;
        const cancelling = takeBack(other, waiting.headers);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        expect(await passing).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect((await cancelling).json()).toMatchObject(revokedByDeletion);
        expect((await accountRow(waiting.accountId))!.deletedAt).toEqual(DUE);
    });

    it("a sign-in that waits for the pass starts a new account", async () => {
        const recorder = recordingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const waiting = await waitingPlayer(other, "player");
        now = DUE;
        const held = recorder.hold();

        const passing = deleteDue(one);
        await held.inside;
        const signingIn = signIn(other, "player");
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        await passing;
        const signedIn = await signingIn;
        expect(signedIn.statusCode).toBe(201);
        expect(signedIn.json().accountId).not.toBe(waiting.accountId);
        expect(
            (await database.select().from(schema.sessions)).map(({ accountId }) => accountId)
        ).toEqual([signedIn.json().accountId]);
    });

    it("a refresh that waits for the pass gets no tokens", async () => {
        const recorder = recordingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const waiting = await waitingPlayer(other, "player");
        now = DUE;
        const held = recorder.hold();

        const passing = deleteDue(one);
        await held.inside;
        const refreshing = refresh(other, waiting.refreshToken);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        await passing;
        expect((await refreshing).json().error).toBe("INVALID_REFRESH_TOKEN");
        expect(await database.select().from(schema.sessions)).toEqual([]);
    });

    it("a link that waits for the pass is refused, and links nothing", async () => {
        const recorder = recordingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const waiting = await waitingPlayer(other, "player");
        now = DUE;
        const held = recorder.hold();

        const passing = deleteDue(one);
        await held.inside;
        const linking = other.inject({
            method: "POST",
            url: "/auth/link",
            headers: waiting.headers,
            payload: { provider: "guest", credential: randomBytes(32).toString("base64url") },
        });
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        await passing;
        expect((await linking).json()).toMatchObject(revokedByDeletion);
        expect(await database.select().from(schema.accountIdentities)).toEqual([]);
    });

    it("a rename that waits for the pass is refused, and the name stays the fallback", async () => {
        const recorder = recordingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const waiting = await waitingPlayer(other, "player");
        const baseId = await found(other, waiting);
        now = DUE;
        const held = recorder.hold();

        const passing = deleteDue(one);
        await held.inside;
        const renaming = rename(other, waiting, baseId, "Rivertown");
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        await passing;
        expect((await renaming).json()).toMatchObject(revokedByDeletion);
        const base = (await database.select().from(schema.bases)).find((row) => row.id === baseId)!;
        expect(base.name).toBe(fallbackName(baseId));
        expect(await database.select().from(schema.actionKeys)).toEqual([]);
    });

    it("a direct message that waits for the pass is refused, and saves nothing", async () => {
        const recorder = recordingBus();
        // By the clock of the sender's server, the date of the deletion hasn't come yet.
        const behind = { now: () => new Date(now.getTime() - (DUE.getTime() - START.getTime())) };
        const [app, other] = [
            await startApp({ domainEvents: recorder.bus }),
            await startApp({ clock: behind }),
        ];
        const sender = await device(app, "sender");
        const senderBase = await found(app, sender);
        const baseId = await found(app, await waitingPlayer(app, "player"));
        now = DUE;
        const pass = recorder.hold();
        const deleted = deleteDue(app);
        await pass.inside;

        const message = post(other, sender, senderBase, `direct/${baseId}`);
        await expectSessions(
            database,
            `wait_event_type = 'Lock' and query like '%from "accounts"%for key share'`,
            1
        );
        pass.release();

        expect(await deleted).toMatchObject({ deletedAccounts: 1 });
        const refused = await message;
        expect({ status: refused.statusCode, error: refused.json().error }).toEqual({
            status: 409,
            error: "CANNOT_MESSAGE",
        });
        expect(await database.select().from(schema.chatChannels)).toEqual([]);
    });

    it("the deletion of the other account of a thread waits, and takes the thread along", async () => {
        const recorder = recordingBus();
        let laterNow = START;
        const [one, other] = [
            await startApp({ domainEvents: recorder.bus }),
            // Its clock is behind when it is asked for the second deletion, so that one is due first.
            await startApp({ accountDeletionGraceDays: 0, clock: { now: () => laterNow } }),
        ];
        const [first, second] = [await device(one, "first"), await device(one, "second")];
        const [firstId, secondId] = [await found(one, first), await found(one, second)];
        expect((await post(one, first, firstId, `direct/${secondId}`)).statusCode).toBe(201);
        await askToDelete(one, first.headers);
        // A session to end, whose event holds the deletion.
        await device(one, "first");
        now = DUE;

        // The first deletion has done everything but commit, and saw the second account there.
        const held = recorder.hold();
        const deletingFirst = deleteDue(one);
        await held.inside;
        await askToDelete(other, second.headers);
        laterNow = DUE;
        const deletingSecond = deleteDue(other);
        await expectSessions(
            database,
            `wait_event_type = 'Lock' and query like '%from "chat_channels"%for update'`,
            1
        );
        held.release();

        const once = { deletedAccounts: 1, failedAccountDeletions: 0 };
        expect([await deletingFirst, await deletingSecond]).toEqual([once, once]);
        expect(await threadsLeft()).toEqual([]);
    });

    it("both deletions wait for the post that makes their thread, and then delete it", async () => {
        const [one, other] = [await startApp(), await startApp()];
        const [author, recipient] = [await device(one, "author"), await device(one, "recipient")];
        const [authorId, recipientId] = [await found(one, author), await found(one, recipient)];
        await database.execute(`
            create function hold_message() returns trigger language plpgsql as $$ begin
                perform pg_advisory_xact_lock_shared(7, 7);
                return new;
            end $$;
            create trigger hold_message before insert on chat_messages
                for each row execute function hold_message();
        `);
        const holder = await database.$client.connect();
        onTestFinished(() => holder.release());
        await holder.query("select pg_advisory_lock(7, 7)");
        const posting = post(one, author, authorId, `direct/${recipientId}`);
        await expectSessions(database, "wait_event = 'advisory'", 1);

        // The recipient's deletion waits for its account, then the author's for its base.
        await askToDelete(one, recipient.headers);
        now = DUE;
        const deletingRecipient = deleteDue(one);
        await expectSessions(
            database,
            `wait_event_type = 'Lock' and query like '%from "accounts"%for update'`,
            1
        );
        await database.execute(
            `update accounts set deletion_requested_at = '${START.toISOString()}',
                deletes_at = '${START.toISOString()}' where id = '${author.accountId}'`
        );
        const deletingAuthor = deleteDue(other);
        await expectRowLockWaiters(database, "bases", 1);
        await holder.query("select pg_advisory_unlock(7, 7)");

        expect((await posting).statusCode).toBe(201);
        const once = { deletedAccounts: 1, failedAccountDeletions: 0 };
        expect([await deletingRecipient, await deletingAuthor]).toEqual([once, once]);
        expect(await threadsLeft()).toEqual([]);
    });

    it("a post into a thread that the pass deletes is refused, and doesn't bring it back", async () => {
        const recorder = recordingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const [first, second] = [await device(one, "first"), await device(one, "second")];
        const [firstId, secondId] = [await found(one, first), await found(one, second)];
        expect((await post(one, first, firstId, `direct/${secondId}`)).statusCode).toBe(201);
        await askToDelete(one, first.headers);
        now = DUE;
        expect(await deleteDue(one)).toMatchObject({ deletedAccounts: 1 });
        await askToDelete(one, second.headers);
        const poster = await device(one, "second");
        now = new Date(DUE.getTime() + 15 * DAY_MS);

        const held = recorder.hold();
        const deleting = deleteDue(one);
        await held.inside;
        const posting = post(other, poster, secondId, `direct/${firstId}`);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        expect(await deleting).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect((await posting).statusCode).not.toBe(201);
        expect(await threadsLeft()).toEqual([]);
    });

    it("posts in world chat go on when the oldest message is the account's", async () => {
        const keepsOne = await copyFixturePack();
        onTestFinished(() => rm(keepsOne, { recursive: true, force: true }));
        await cp(contentPackDir, keepsOne, { recursive: true });
        await writeFile(join(keepsOne, "chat.json"), JSON.stringify({ world: { keep: 1 } }));
        const recorder = recordingBus();
        const [one, other] = [
            await startApp({ contentPackDir: keepsOne, domainEvents: recorder.bus }),
            await startApp({ contentPackDir: keepsOne }),
        ];
        const [player, poster] = [await device(one, "player"), await device(one, "poster")];
        const [baseId, posterId] = [await found(one, player), await found(one, poster)];
        expect((await post(one, player, baseId, "world")).statusCode).toBe(201);
        await askToDelete(one, player.headers);
        // A session to end, whose event holds the deletion.
        await device(one, "player");
        now = DUE;
        const again = await device(other, "poster");

        // The deletion has renamed the message, and commits only after the first post's answer.
        const held = recorder.hold();
        const deleting = deleteDue(one);
        await held.inside;
        const posted = await post(other, again, posterId, "world");
        held.release();

        expect(await deleting).toEqual({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(posted.statusCode, posted.body).toBe(201);
        // The post left the held message, and the next one deletes it.
        const { seq } = schema.chatMessages;
        const kept = () => database.select({ seq }).from(schema.chatMessages).orderBy(seq);
        expect(await kept()).toEqual([{ seq: 1 }, { seq: 2 }]);
        now = new Date(DUE.getTime() + 60_000);
        expect((await post(other, again, posterId, "world")).statusCode).toBe(201);
        expect(await kept()).toEqual([{ seq: 3 }]);
    });

    it("a device and settings that wait for the pass are refused, and saved nowhere", async () => {
        const recorder = recordingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const waiting = await waitingPlayer(other, "player");
        const baseId = await found(other, waiting);
        now = DUE;
        const held = recorder.hold();

        const passing = deleteDue(one);
        await held.inside;
        const registering = registerPhone(other, waiting, "phone");
        const setting = turnOffJobPushes(other, waiting, baseId);
        await expectSessions(database, "wait_event_type = 'Lock'", 2);
        held.release();

        await passing;
        expect((await registering).json()).toMatchObject(revokedByDeletion);
        expect((await setting).json()).toMatchObject(revokedByDeletion);
        expect(await database.select().from(schema.notificationDevices)).toEqual([]);
        expect(await database.select().from(schema.notificationSettings)).toEqual([]);
    });

    it("a founding that waits for the pass founds nothing", async () => {
        const recorder = recordingBus();
        const [one, other] = [await startApp({ domainEvents: recorder.bus }), await startApp()];
        const waiting = await waitingPlayer(other, "player");
        now = DUE;
        const held = recorder.hold();

        const passing = deleteDue(one);
        await held.inside;
        const founding = other.inject({ method: "POST", url: "/bases", headers: waiting.headers });
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        held.release();

        await passing;
        expect((await founding).json()).toMatchObject(revokedByDeletion);
        expect(await database.select().from(schema.bases)).toEqual([]);
    });
});
