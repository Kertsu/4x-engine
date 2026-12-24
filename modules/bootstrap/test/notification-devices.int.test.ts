import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { loadContentPack } from "../src/app.js";
import { createAccount, type TestAccount } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { spawnServer } from "./server-process.js";
import { createApp, createAppAsSent } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let packDir: string;
let now = new Date("2026-01-01T00:00:00Z");

const NOTIFICATIONS = {
    triggers: {
        "attack.incoming": { playerCanDisable: false },
        "job.done": {},
        "march.returned": { collapseSeconds: 60 },
    },
};

/** Long and random, as a real token is: no message may show any part of it. */
const TOKEN = `fcm:${"secret".repeat(30)}:${crypto.randomUUID()}`;

beforeAll(async () => {
    postgres = await startPostgres();
    packDir = await copyFixturePack();
    await writeFile(join(packDir, "notifications.json"), JSON.stringify(NOTIFICATIONS));
}, 120_000);

afterAll(async () => {
    await rm(packDir, { force: true, recursive: true });
    await postgres?.stop();
});

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** A server on the test's database and clock. */
async function startApp(): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir: packDir,
        authSecret: "test",
        clock: { now: () => now },
        adminToken: "admin",
    });
    onTestFinished(() => app.close());

    return app;
}

const register = (
    app: FastifyInstance,
    { headers }: Pick<TestAccount, "headers">,
    deviceId: string,
    body: object = { platform: "android", token: TOKEN }
) =>
    app.inject({
        method: "PUT",
        url: `/accounts/me/devices/${deviceId}`,
        headers,
        payload: body,
    });

/**
 * Every delete of a device waits, holding its row, while the test holds the lock (7, 7). Before the
 * delete: a cascade runs what comes after its deletes only once it has done all of them.
 */
const holdDeviceDeletes = () =>
    database.execute(`
        create function hold_device() returns trigger language plpgsql as $$ begin
            perform pg_advisory_xact_lock_shared(7, 7);
            return old;
        end $$;
        create trigger hold_device before delete on notification_devices
            for each row execute function hold_device();
    `);

const refresh = (app: FastifyInstance, refreshToken: string) =>
    app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });

const withToken = (token: string) => ({ platform: "android", token });

async function devices() {
    const { rows } = await database.execute<{
        account_id: string;
        device_id: string;
        session_id: string;
        token: string;
    }>("select account_id, device_id, session_id, token from notification_devices order by 2");
    return rows;
}

describe("notifications.json", () => {
    it("with a trigger the engine doesn't know stops the boot", async () => {
        const directory = await copyFixturePack();
        onTestFinished(() => rm(directory, { force: true, recursive: true }));
        await writeFile(
            join(directory, "notifications.json"),
            JSON.stringify({ triggers: { "attack.started": {} } })
        );

        expect(() => loadContentPack(directory)).toThrow(/Unrecognized key.*attack\.started/);
    });
});

async function foundBase(app: FastifyInstance) {
    const account = await createAccount(app);
    const founded = await app.inject({
        method: "POST",
        url: "/bases",
        headers: account.headers,
    });
    expect(founded.statusCode).toBe(201);
    return { ...account, baseId: founded.json<{ id: string }>().id };
}

describe("a base's notification settings", () => {
    it("list every trigger the pack enables, on until the player turns it off", async () => {
        const app = await startApp();
        const { headers, baseId } = await foundBase(app);
        const url = `/bases/${baseId}/notification-settings`;

        const before = await app.inject({ method: "GET", url, headers });
        expect(before.json()).toEqual({
            triggers: [
                { trigger: "attack.incoming", enabled: true, playerCanDisable: false },
                { trigger: "job.done", enabled: true, playerCanDisable: true },
                { trigger: "march.returned", enabled: true, playerCanDisable: true },
            ],
        });

        const put = await app.inject({
            method: "PUT",
            url,
            headers,
            payload: { disabled: ["job.done", "job.done"] },
        });
        expect(put.statusCode).toBe(200);
        expect((await app.inject({ method: "GET", url, headers })).json()).toEqual(put.json());
        expect(put.json().triggers[1]).toEqual({
            trigger: "job.done",
            enabled: false,
            playerCanDisable: true,
        });

        await app.inject({ method: "PUT", url, headers, payload: { disabled: [] } });
        expect((await app.inject({ method: "GET", url, headers })).json()).toEqual(before.json());
    });

    it.each([
        [{ disabled: ["attack.incoming"] }, 400, "NOTIFICATION_NOT_DISABLABLE"],
        [{ disabled: ["alliance.invite"] }, 400, "NOTIFICATION_NOT_DISABLABLE"],
        [{ disabled: ["attack.started"] }, 400, "BAD_REQUEST"],
        [{ disabled: "job.done" }, 400, "BAD_REQUEST"],
        [{}, 400, "BAD_REQUEST"],
    ])("refuse %j, and change nothing", async (payload, status, error) => {
        const app = await startApp();
        const { headers, baseId } = await foundBase(app);
        const url = `/bases/${baseId}/notification-settings`;

        const response = await app.inject({ method: "PUT", url, headers, payload });

        expect(response.statusCode).toBe(status);
        expect(response.json().error).toBe(error);
        const { rows } = await database.execute("select * from notification_settings");
        expect(rows).toEqual([]);
    });

    it("belong to the base's owner alone", async () => {
        const app = await startApp();
        const { baseId } = await foundBase(app);
        const other = await createAccount(app);
        const url = `/bases/${baseId}/notification-settings`;

        const read = await app.inject({ method: "GET", url, headers: other.headers });
        const write = await app.inject({
            method: "PUT",
            url,
            headers: other.headers,
            payload: { disabled: ["job.done"] },
        });

        expect([read.statusCode, write.statusCode]).toEqual([404, 404]);
    });

    it("change once for a key sent twice", async () => {
        const app = await startApp();
        const { headers, baseId } = await foundBase(app);
        const url = `/bases/${baseId}/notification-settings`;
        const key = crypto.randomUUID();
        const send = (disabled: Array<string>, idempotencyKey = key) =>
            app.inject({
                method: "PUT",
                url,
                headers: { ...headers, "idempotency-key": idempotencyKey },
                payload: { disabled },
            });

        const first = await send(["job.done"]);
        await send([], crypto.randomUUID());
        const repeat = await send(["job.done"]);

        expect(repeat.headers["idempotent-replayed"]).toBe("true");
        expect(repeat.json()).toEqual(first.json());
        const current = await app.inject({ method: "GET", url, headers });
        expect(current.json().triggers[1].enabled).toBe(true);
    });

    it("are on again for a trigger the pack no longer lets players turn off", async () => {
        const app = await startApp();
        const { headers, baseId } = await foundBase(app);
        const url = `/bases/${baseId}/notification-settings`;
        await app.inject({ method: "PUT", url, headers, payload: { disabled: ["job.done"] } });
        await app.close();

        const locked = await copyFixturePack();
        onTestFinished(() => rm(locked, { force: true, recursive: true }));
        await writeFile(
            join(locked, "notifications.json"),
            JSON.stringify({ triggers: { "job.done": { playerCanDisable: false } } })
        );
        const updated = await createApp({
            databaseUrl,
            contentPackDir: locked,
            authSecret: "test",
            clock: { now: () => now },
        });
        onTestFinished(() => updated.close());

        expect((await updated.inject({ method: "GET", url, headers })).json()).toEqual({
            triggers: [{ trigger: "job.done", enabled: true, playerCanDisable: false }],
        });
    });

    it("are empty without notifications.json", async () => {
        const plain = await createApp({
            databaseUrl,
            contentPackDir: (await import("./content-packs.js")).fixturePack,
            authSecret: "test",
        });
        onTestFinished(() => plain.close());
        const { headers, baseId } = await foundBase(plain);

        const response = await plain.inject({
            method: "GET",
            url: `/bases/${baseId}/notification-settings`,
            headers,
        });

        expect(response.json()).toEqual({ triggers: [] });
    });
});

describe("a device", () => {
    it("is registered for the caller's session, and its token is never shown", async () => {
        const app = await startApp();
        const account = await createAccount(app);

        const response = await register(app, account, "phone-1");

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
            deviceId: "phone-1",
            platform: "android",
            registeredAt: now.toISOString(),
        });
        const [device] = await devices();
        expect(device).toMatchObject({ account_id: account.accountId, token: TOKEN });
        const { rows } = await database.execute<{ id: string }>("select id from sessions");
        expect(device.session_id).toBe(rows[0].id);
    });

    it("sent again with the same key registers once and answers the same", async () => {
        const app = await startApp();
        const account = await createAccount(app);
        const headers = { ...account.headers, "idempotency-key": crypto.randomUUID() };
        const send = () => register(app, { ...account, headers }, "phone-1");

        const first = await send();
        now = new Date(now.getTime() + 60_000);
        const repeat = await send();

        expect(repeat.headers["idempotent-replayed"]).toBe("true");
        expect(repeat.json()).toEqual(first.json());
        expect(repeat.body).not.toContain(TOKEN.slice(10, 40));
    });

    it("needs an Idempotency-Key, also to be forgotten", async () => {
        const server = await createAppAsSent({
            databaseUrl,
            contentPackDir: packDir,
            authSecret: "test",
        });
        onTestFinished(() => server.close());
        const response = await server.inject({
            method: "POST",
            url: "/accounts",
        });
        const headers = { authorization: `Bearer ${response.json().accessToken}` };

        const put = await server.inject({
            method: "PUT",
            url: "/accounts/me/devices/phone",
            headers,
            payload: { platform: "ios", token: TOKEN },
        });
        const remove = await server.inject({
            method: "DELETE",
            url: "/accounts/me/devices/phone",
            headers,
        });

        expect([put.json().error, remove.json().error]).toEqual([
            "IDEMPOTENCY_KEY_REQUIRED",
            "IDEMPOTENCY_KEY_REQUIRED",
        ]);
    });

    it.each([
        ["phone-1", { platform: "android", token: "" }],
        ["phone-1", { platform: "android", token: `${TOKEN} ` }],
        ["phone-1", { platform: "android", token: `${TOKEN}\n` }],
        ["phone-1", { platform: "android", token: TOKEN.padEnd(4097, "x") }],
        ["phone-1", { platform: "symbian", token: TOKEN }],
        ["phone-1", { platform: "android", token: TOKEN, label: "x" }],
        ["phone 1", { platform: "android", token: TOKEN }],
        ["p".repeat(65), { platform: "android", token: TOKEN }],
    ])("is refused for %s %j without repeating the token", async (deviceId, body) => {
        const app = await startApp();
        const account = await createAccount(app);

        const response = await register(app, account, encodeURIComponent(deviceId), body);

        expect(response.statusCode).toBe(400);
        expect(response.body).not.toContain(TOKEN.slice(10, 40));
        expect(await devices()).toEqual([]);
    });

    it("moves to the account that registers its token, and to the device that has it", async () => {
        const app = await startApp();
        const first = await createAccount(app);
        const second = await createAccount(app);

        await register(app, first, "old-phone");
        await register(app, first, "phone");
        expect(await devices()).toMatchObject([
            { account_id: first.accountId, device_id: "phone" },
        ]);

        await register(app, second, "shared-phone");
        expect(await devices()).toMatchObject([
            { account_id: second.accountId, device_id: "shared-phone", token: TOKEN },
        ]);

        await register(app, second, "shared-phone", { platform: "android", token: "new-token" });
        expect(await devices()).toMatchObject([
            { account_id: second.accountId, device_id: "shared-phone", token: "new-token" },
        ]);
    });

    it("registered by two accounts at once ends with one of them, and fails neither", async () => {
        const app = await startApp();
        const first = await createAccount(app);
        const second = await createAccount(app);
        // The first insert of the token waits, holding its key, until the test lets it go.
        await database.execute(`
            create function hold_device() returns trigger language plpgsql as $$ begin
                perform pg_advisory_xact_lock_shared(7, 7);
                return new;
            end $$;
            create trigger hold_device after insert on notification_devices
                for each row execute function hold_device();
        `);
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        const answers = await holder.transaction(async (transaction) => {
            await transaction.execute("select pg_advisory_xact_lock(7, 7)");
            const one = register(app, first, "phone");
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            const other = register(app, second, "phone");
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            return [one, other];
        });

        expect((await Promise.all(answers)).map(({ statusCode }) => statusCode)).toEqual([
            200, 200,
        ]);
        expect(await devices()).toMatchObject([{ account_id: second.accountId, token: TOKEN }]);
    });

    it.each([
        {
            by: "a refresh with a spent token",
            reason: "refresh-reuse",
            end: (app: FastifyInstance, { refreshToken }: TestAccount) =>
                refresh(app, refreshToken),
        },
        {
            by: "a logout",
            reason: "logout",
            end: (app: FastifyInstance, { headers }: TestAccount) =>
                app.inject({ method: "POST", url: "/auth/logout", headers }),
        },
        {
            by: "a ban",
            reason: "ban",
            end: (app: FastifyInstance, { accountId }: TestAccount) =>
                app.inject({
                    method: "POST",
                    url: `/admin/accounts/${accountId}/ban`,
                    headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
                    payload: { reasonCode: "spam", until: null },
                }),
        },
    ])(
        "that waits for $by, which ends its session, is refused and takes no token",
        async ({ reason, end }) => {
            const app = await startApp();
            const other = await createAccount(app);
            const caller = await createAccount(app);
            await register(app, other, "phone");
            // Used twice, so that the caller's first token is spent and no retry of the last.
            const second = await refresh(app, caller.refreshToken);
            await refresh(app, second.json<{ refreshToken: string }>().refreshToken);
            // What ends the session holds it until the test lets it go.
            await database.execute(`
                create function hold_session() returns trigger language plpgsql as $$ begin
                    perform pg_advisory_xact_lock_shared(7, 7);
                    return new;
                end $$;
                create trigger hold_session after update on sessions
                    for each row execute function hold_session();
            `);
            const holder = connectForTest(databaseUrl, { poolSize: 1 });

            const [ending, registering] = await holder.transaction(async (transaction) => {
                await transaction.execute("select pg_advisory_xact_lock(7, 7)");
                const ended = end(app, caller);
                await expectSessions(database, "wait_event_type = 'Lock'", 1);
                const registration = register(app, caller, "phone");
                await expectSessions(database, "wait_event_type = 'Lock'", 2);
                return [ended, registration];
            });

            await ending;
            const { rows } = await database.execute(
                `select revoke_reason from sessions where account_id = '${caller.accountId}'`
            );
            expect(rows).toEqual([{ revoke_reason: reason }]);
            expect((await registering).json()).toMatchObject({ error: "SESSION_REVOKED", reason });
            expect(await devices()).toMatchObject([{ account_id: other.accountId, token: TOKEN }]);
        }
    );

    it("keeps its account when two accounts swap the tokens of devices of the same id", async () => {
        const app = await startApp();
        const first = await createAccount(app);
        const second = await createAccount(app);
        await register(app, first, "phone", withToken("token-1"));
        await register(app, second, "phone", withToken("token-2"));
        await holdDeviceDeletes();
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        // The first has deleted the row the second wants when the second starts.
        const answers = await holder.transaction(async (transaction) => {
            await transaction.execute("select pg_advisory_xact_lock(7, 7)");
            const one = register(app, first, "phone", withToken("token-2"));
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            const other = register(app, second, "phone", withToken("token-1"));
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            return [one, other];
        });

        expect((await Promise.all(answers)).map(({ statusCode }) => statusCode)).toEqual([
            200, 200,
        ]);
        const { rows } = await database.execute(
            "select account_id, token from notification_devices order by token"
        );
        expect(rows).toEqual([
            { account_id: second.accountId, token: "token-1" },
            { account_id: first.accountId, token: "token-2" },
        ]);
    });

    it.each([
        ["token-1", "token-2"],
        ["token-2", "token-1"],
    ])(
        "never deadlocks with maintenance that deletes the sessions of %s and %s",
        async (oldToken, wantedToken) => {
            const app = await createApp({
                databaseUrl,
                contentPackDir: packDir,
                authSecret: "test",
                clock: { now: () => now },
                identityFake: true,
                refreshTokenTtlDays: 30,
                maintenanceToken: "maintenance",
            });
            onTestFinished(() => app.close());
            const signIn = async () => {
                const { accessToken, accountId } = (
                    await app.inject({
                        method: "POST",
                        url: "/auth/sign-in",
                        payload: { provider: "fake", credential: { subject: "swapper" } },
                    })
                ).json<{ accessToken: string; accountId: string }>();
                return { accountId, headers: { authorization: `Bearer ${accessToken}` } };
            };
            const other = await createAccount(app);
            await register(app, other, "phone", withToken(wantedToken));
            await register(app, await signIn(), "phone", withToken(oldToken));
            now = new Date(now.getTime() + 40 * 24 * 3600 * 1000);
            const caller = await signIn();
            await holdDeviceDeletes();
            const holder = connectForTest(databaseUrl, { poolSize: 1 });

            const [pruning, registering] = await holder.transaction(async (transaction) => {
                await transaction.execute("select pg_advisory_xact_lock(7, 7)");
                const prune = app.inject({
                    method: "POST",
                    url: "/maintenance/prune",
                    headers: { authorization: "Bearer maintenance" },
                });
                await expectSessions(database, "wait_event_type = 'Lock'", 1);
                const registration = register(app, caller, "phone", withToken(wantedToken));
                await expectSessions(database, "wait_event_type = 'Lock'", 2);
                return [prune, registration];
            });

            expect((await pruning).statusCode).toBe(200);
            expect((await registering).statusCode).toBe(200);
            expect(await devices()).toMatchObject([
                { account_id: caller.accountId, token: wantedToken },
            ]);
        }
    );

    it("is one of at most 10 of an account: the one registered longest ago goes", async () => {
        const app = await startApp();
        const account = await createAccount(app);
        for (let index = 0; index < 11; index += 1) {
            now = new Date(now.getTime() + 1000);
            const token = `token-${index}`;
            expect(
                (await register(app, account, `device-${index}`, { platform: "ios", token }))
                    .statusCode
            ).toBe(200);
        }

        const kept = (await devices()).map(({ device_id }) => device_id);
        expect(kept).toHaveLength(10);
        expect(kept).not.toContain("device-0");

        // Registered again, a device counts from then on.
        now = new Date(now.getTime() + 1000);
        await register(app, account, "device-1", { platform: "ios", token: "token-1" });
        await register(app, account, "device-11", { platform: "ios", token: "token-11" });
        const after = (await devices()).map(({ device_id }) => device_id);
        expect(after).toContain("device-1");
        expect(after).not.toContain("device-2");
    });

    it("is forgotten on DELETE, which a device the account doesn't have also answers", async () => {
        const app = await startApp();
        const first = await createAccount(app);
        const second = await createAccount(app);
        await register(app, first, "phone");
        const remove = (account: TestAccount) =>
            app.inject({
                method: "DELETE",
                url: "/accounts/me/devices/phone",
                headers: account.headers,
            });

        expect((await remove(second)).statusCode).toBe(204);
        expect(await devices()).toHaveLength(1);
        expect((await remove(first)).statusCode).toBe(204);
        expect((await remove(first)).statusCode).toBe(204);
        expect(await devices()).toEqual([]);
    });

    it("goes with its session when maintenance deletes that", async () => {
        const app = await startApp();
        const account = await createAccount(app);
        await register(app, account, "phone");

        await database.execute("delete from sessions");

        expect(await devices()).toEqual([]);
    });
});

describe("a device token", () => {
    it("is in no log line, also when the query that holds it fails", async () => {
        const server = spawnServer(databaseUrl, {
            CONTENT_PACK: packDir,
            DATABASE_LOCK_TIMEOUT_SECONDS: "0.5",
        });
        const url = await server.listening();
        const send = async (method: string, path: string, body: object, token?: string) => {
            const response = await fetch(`${url}${path}`, {
                method,
                headers: {
                    "content-type": "application/json",
                    "idempotency-key": crypto.randomUUID(),
                    ...(token && { authorization: `Bearer ${token}` }),
                },
                body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.text() };
        };
        const account = async (): Promise<string> => {
            const { accessToken } = z
                .object({ accessToken: z.string() })
                .parse(JSON.parse((await send("POST", "/accounts", {})).body));
            return accessToken;
        };
        const first = await account();
        const second = await account();
        const device = { platform: "android", token: TOKEN };
        expect((await send("PUT", "/accounts/me/devices/phone", device, first)).status).toBe(200);

        // The second account's registration of the same token waits for this lock, and gives up.
        const held = connectForTest(databaseUrl, { poolSize: 1 });
        const holding = held.transaction(async (transaction) => {
            await transaction.execute("select * from notification_devices for update");
            await expect
                .poll(
                    async () =>
                        (await send("PUT", "/accounts/me/devices/phone", device, second)).status,
                    WAIT
                )
                .toBe(503);
        });
        await holding;
        const refused = await send(
            "PUT",
            "/accounts/me/devices/phone",
            { ...device, platform: "x" },
            second
        );

        expect(refused.status).toBe(400);
        await expect.poll(() => server.output(), WAIT).toContain("server busy");
        // The failed query is logged, without the values it held.
        expect(server.output()).toContain("55P03");
        expect(server.output()).not.toContain(TOKEN.slice(10, 40));
    });
});
