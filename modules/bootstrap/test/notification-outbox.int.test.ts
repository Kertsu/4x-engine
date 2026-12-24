import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DomainEventBus,
    NOTIFICATION_BATCH_SIZE,
    NOTIFICATION_LEASE_MS,
    NotificationDispatcher,
    type MarchDispatched,
    type ArrivalKind,
    type NotificationSource,
    type NotificationSources,
} from "@4x-engine/application";
import { MAX_SEND_ATTEMPTS, retryDelaySeconds, type NotificationTrigger } from "@4x-engine/core";
import {
    activatePack,
    DEFAULT_DATABASE_LIMITS,
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    type Connection,
    type DatabaseLimits,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack, loadPack } from "../src/app.js";
import { oneAtATime } from "../src/background/one-at-a-time.js";
import { createAccount } from "./accounts.js";
import { addArrival, testArrival, testKind } from "./arrival-kinds.js";
import { copyFixturePack } from "./content-packs.js";
import { FakeNotificationAdapter } from "./fake-notification-adapter.js";
import { spawnServer } from "./server-process.js";
import { createApp, TEST_AUTH, withActionKeys } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    startPostgres,
    terminateSessions,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const START = new Date("2026-01-01T00:00:00Z");
const COLLAPSE_SECONDS = 60;

const NOTIFICATIONS = {
    triggers: {
        "attack.incoming": { playerCanDisable: false, collapseSeconds: COLLAPSE_SECONDS },
        "job.done": {},
    },
};

/**
 * For these tests, a march.dispatched to a base asks for a push to that base, keyed by the march's
 * id, at its arrival. One to anything else takes back the push of its id. The start of the id says
 * which trigger the march stands for: only the source of `prefix` hears `<prefix>:1`.
 */
const marchesOf =
    (prefix: string): NotificationSource<"march.dispatched"> =>
    ({ payload }) => {
        const { marchId, target, arrivesAt } = payload;
        if (!marchId.startsWith(`${prefix}:`)) {
            return [];
        }
        if (!("baseId" in target)) {
            return [{ cancel: marchId }];
        }

        return [
            {
                schedule: {
                    sourceKey: marchId,
                    baseId: target.baseId,
                    deliverAt: arrivesAt,
                    data: { marchId, fromBaseId: payload.baseId, at: arrivesAt.toISOString() },
                },
            },
        ];
    };

const SOURCES = {
    "attack.incoming": { "march.dispatched": marchesOf("attack") },
    "job.done": { "march.dispatched": marchesOf("job") },
    "scout.incoming": { "march.dispatched": marchesOf("scout") },
} satisfies NotificationSources;

/** SOURCES, with one more for the sessions that end, under `trigger`. */
const withSessionSource = (
    trigger: keyof typeof SOURCES,
    source: NotificationSource<"account.sessions-revoked">
): NotificationSources => ({
    ...SOURCES,
    [trigger]: { ...SOURCES[trigger], "account.sessions-revoked": source },
});

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let packDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
    packDir = await copyFixturePack();
    await writeFile(join(packDir, "notifications.json"), JSON.stringify(NOTIFICATIONS));
});

afterAll(async () => {
    await rm(packDir, { force: true, recursive: true });
    await postgres?.stop();
});

beforeEach(async () => {
    now = START;
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    await runMigrations(database);
    await openFirstWorld(database, START);
});

const later = (seconds: number) => new Date(now.getTime() + seconds * 1000);

/** A march of `id` from nowhere in particular to `target`, arriving `inSeconds` from now. */
function march(id: string, target: string | null, inSeconds = 0): MarchDispatched {
    return {
        marchId: id,
        baseId: "00000000-0000-4000-8000-000000000000",
        worldId: "00000000-0000-4000-8000-000000000000",
        target: target ? { baseId: target } : { spawnId: "anywhere" },
        rally: null,
        arrivesAt: later(inSeconds),
        returnsAt: later(inSeconds),
    };
}

/** A pack that enables these triggers and no other, removed when the test ends. */
async function packWith(...triggers: Array<NotificationTrigger>): Promise<string> {
    const directory = await copyFixturePack();
    onTestFinished(() => rm(directory, { force: true, recursive: true }));
    const enabled = Object.fromEntries(triggers.map((trigger) => [trigger, {}]));
    await writeFile(join(directory, "notifications.json"), JSON.stringify({ triggers: enabled }));

    return directory;
}

/** Makes the pack the active one, as a server that boots with it does. */
const activate = (directory: string) => activatePack(database, loadPack(directory).version);

type ServerOptions = {
    adapter?: FakeNotificationAdapter | null;
    pack?: string;
    sources?: NotificationSources;
    pruneMarginMs?: number;
    limits?: Partial<DatabaseLimits>;
    arrivalKinds?: ReadonlyArray<ArrivalKind>;
    connection?: Connection["db"];
};

/** A server on the test's database and clock, with services the test can reach. */
function startServer({
    adapter = new FakeNotificationAdapter(),
    pack = packDir,
    sources = SOURCES,
    pruneMarginMs,
    limits = {},
    arrivalKinds,
    connection = connectForTest(databaseUrl),
}: ServerOptions = {}) {
    const sourceFailures: Array<{ error: unknown; type: string }> = [];
    const bus = new DomainEventBus(() => {});
    const loaded = loadPack(pack);
    const services = createServices({
        pack: loaded.content,
        packIdentity: loaded.version,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(connection, {
            ...DEFAULT_DATABASE_LIMITS,
            ...limits,
        }),
        domainEvents: bus,
        auth: { ...TEST_AUTH, accountDeletionGraceDays: 0 },
        arrivals: { kinds: arrivalKinds },
        notificationAdapter: adapter ?? undefined,
        notificationSources: sources,
        onNotificationSourceFailure: (error, type) => void sourceFailures.push({ error, type }),
    });
    const api = withActionKeys(
        buildApi(services, { maintenanceToken: "maintenance", pruneMarginMs })
    );
    onTestFinished(() => api.close());

    /** Carries out a player's action that publishes these marches. */
    const act = (...marches: Array<MarchDispatched>) =>
        services.actions.within(
            { accountId: crypto.randomUUID(), key: crypto.randomUUID(), requestHash: "test" },
            () => {},
            () =>
                services.actions.run(
                    async ({ domainEvents }) => {
                        for (const dispatched of marches) {
                            domainEvents.publish("march.dispatched", dispatched);
                        }
                        return { answer: "done", saved: null };
                    },
                    async () => "repeat"
                )
        );
    const dispatch = () => {
        const { notificationDispatcher } = services;
        if (!notificationDispatcher) {
            throw new Error("this server has no adapter");
        }
        return notificationDispatcher.dispatch();
    };

    return { api, bus, services, adapter, act, dispatch, sourceFailures };
}

/** A player with a base and a device, on `api`. */
async function player(api: FastifyInstance, token = `token-${crypto.randomUUID()}`) {
    const account = await createAccount(api);
    const founded = await api.inject({ method: "POST", url: "/bases", headers: account.headers });
    expect(founded.statusCode).toBe(201);
    const device = await api.inject({
        method: "PUT",
        url: "/accounts/me/devices/phone",
        headers: account.headers,
        payload: { platform: "android", token },
    });
    expect(device.statusCode).toBe(200);

    return { ...account, baseId: founded.json<{ id: string }>().id, token };
}

/** Sends "attack:1", and lets the test change what is due meanwhile; the send then fails. */
async function failSendDuring(
    server: ReturnType<typeof startServer>,
    meanwhile: () => Promise<void>
) {
    const { adapter } = server;
    if (!adapter) {
        throw new Error("no adapter");
    }
    const before = adapter.started.length;
    adapter.hold();
    const sending = server.dispatch();
    await vi.waitUntil(() => adapter.started.length === before + 1, WAIT);
    await meanwhile();
    adapter.failures = 1;
    adapter.letGo();
    await sending;
}

async function intents() {
    const { rows } = await database.execute<{
        source_key: string;
        status: string;
        attempts: number;
        due_at: string;
    }>("select source_key, status, attempts, due_at from notification_intents order by source_key");
    return rows.map((row) => ({ ...row, due_at: new Date(row.due_at) }));
}

const deviceCount = async () =>
    (await database.execute("select * from notification_devices")).rows.length;

const sentIds = (adapter: FakeNotificationAdapter | null) =>
    (adapter?.sent ?? []).map(({ message }) => message.data.marchId);

describe("an intent", () => {
    it("is written in the action's transaction, and the push names its base and world", async () => {
        const server = startServer();
        const target = await player(server.api);

        await server.act(march("attack:1", target.baseId));
        expect(await intents()).toMatchObject([{ source_key: "attack:1", status: "pending" }]);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });

        const { rows } = await database.execute<{ home_world_id: string }>(
            "select home_world_id from bases"
        );
        expect(server.adapter?.sent).toEqual([
            {
                message: {
                    id: expect.any(String),
                    type: "attack.incoming",
                    baseId: target.baseId,
                    worldId: rows[0].home_world_id,
                    data: {
                        marchId: "attack:1",
                        fromBaseId: expect.any(String),
                        at: now.toISOString(),
                    },
                    createdAt: now,
                },
                targets: [{ deviceId: "phone", platform: "android", token: target.token }],
            },
        ]);
        expect(await intents()).toMatchObject([{ status: "sent", attempts: 1 }]);
    });

    it("rolls back with its action", async () => {
        const server = startServer();
        const target = await player(server.api);
        server.bus.listen("march.dispatched", ({ payload }) => {
            if (payload.marchId === "attack:fails") {
                throw new Error("the action fails");
            }
        });

        await expect(
            server.act(march("attack:1", target.baseId), march("attack:fails", target.baseId))
        ).rejects.toThrow("the action fails");

        expect(await intents()).toEqual([]);
    });

    it("is replaced, moved and taken back by its source key", async () => {
        const server = startServer();
        const target = await player(server.api);

        await server.act(march("job:1", target.baseId, 600), march("job:2", target.baseId, 600));
        await server.act(march("job:1", target.baseId, 60), march("job:2", null));
        expect(await intents()).toMatchObject([{ source_key: "job:1", due_at: later(60) }]);

        now = later(60);
        await server.dispatch();
        expect(sentIds(server.adapter)).toEqual(["job:1"]);
    });

    it("of a key changed twice in one action is the last change", async () => {
        const server = startServer();
        const target = await player(server.api);

        await server.act(march("job:1", target.baseId), march("job:1", null));
        await server.act(march("job:2", null), march("job:2", target.baseId, 30));

        expect(await intents()).toMatchObject([{ source_key: "job:2", due_at: later(30) }]);
    });

    it("due later waits until then", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId, 600));

        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        now = later(599);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        now = later(1);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
    });

    it("isn't written for a trigger the pack doesn't enable, or one the player turned off", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.api.inject({
            method: "PUT",
            url: `/bases/${target.baseId}/notification-settings`,
            headers: target.headers,
            payload: { disabled: ["job.done"] },
        });

        await server.act(march("scout:1", target.baseId), march("job:1", target.baseId));
        await server.act(march("attack:1", target.baseId));

        expect((await intents()).map(({ source_key }) => source_key)).toEqual(["attack:1"]);
    });

    it("isn't sent once the player turned its trigger off, or the pack no longer enables it", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId), march("attack:1", target.baseId));
        await server.api.inject({
            method: "PUT",
            url: `/bases/${target.baseId}/notification-settings`,
            headers: target.headers,
            payload: { disabled: ["job.done"] },
        });

        const changed = await packWith("job.done");
        await activate(changed);
        const updated = startServer({ pack: changed });

        expect(await updated.dispatch()).toMatchObject({ sent: 0, skipped: 2 });
        expect(await intents()).toMatchObject([{ status: "skipped" }, { status: "skipped" }]);
    });

    it("isn't written on a server without an adapter, which has no dispatcher", async () => {
        const server = startServer({ adapter: null });
        const target = await player(server.api);

        await server.act(march("attack:1", target.baseId));

        expect(await intents()).toEqual([]);
        expect(server.services.notificationDispatcher).toBeNull();
        const route = await server.api.inject({
            method: "POST",
            url: "/maintenance/notifications",
            headers: { authorization: "Bearer maintenance" },
        });
        expect(route.statusCode).toBe(404);
    });
});

describe("collapsing", () => {
    it("sends a key asked for within collapseSeconds of its push once, at the window's end, with its newest data", async () => {
        const server = startServer();
        const target = await player(server.api);
        const sentAt = now;

        await server.act(march("attack:1", target.baseId));
        await server.act(march("attack:1", target.baseId));
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        now = later(20);
        await server.act(march("attack:1", target.baseId));
        expect(await server.dispatch()).toMatchObject({ sent: 0, postponed: 1 });
        expect(await intents()).toMatchObject([
            {
                status: "pending",
                attempts: 0,
                due_at: new Date(sentAt.getTime() + COLLAPSE_SECONDS * 1000),
            },
        ]);
        now = later(20);
        await server.act(march("attack:1", target.baseId));
        expect(await server.dispatch()).toMatchObject({ sent: 0, postponed: 1 });
        const newest = now.toISOString();
        now = new Date(sentAt.getTime() + (COLLAPSE_SECONDS - 1) * 1000);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        now = later(1);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });

        expect(server.adapter?.sent.map(({ message }) => message.data.at)).toEqual([
            sentAt.toISOString(),
            newest,
        ]);
        expect(await intents()).toMatchObject([{ status: "sent", attempts: 1 }]);
    });

    it("sends nothing for a key taken back while it waits for the window's end", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("attack:1", target.baseId));
        await server.dispatch();
        now = later(20);
        await server.act(march("attack:1", target.baseId));
        expect(await server.dispatch()).toMatchObject({ postponed: 1 });

        await server.act(march("attack:1", null));
        now = later(COLLAPSE_SECONDS);

        expect(await server.dispatch()).toMatchObject({ sent: 0, postponed: 0 });
        expect(sentIds(server.adapter)).toEqual(["attack:1"]);
    });

    it("still waits for the window when a key taken back is asked for again", async () => {
        const server = startServer();
        const target = await player(server.api);
        const sentAt = now;
        await server.act(march("attack:1", target.baseId));
        await server.dispatch();
        now = later(10);
        await server.act(march("attack:1", target.baseId));
        expect(await server.dispatch()).toMatchObject({ postponed: 1 });

        now = later(5);
        await server.act(march("attack:1", null));
        now = later(5);
        await server.act(march("attack:1", target.baseId));

        expect(await server.dispatch()).toMatchObject({ sent: 0, postponed: 1 });
        expect(await intents()).toMatchObject([
            { due_at: new Date(sentAt.getTime() + COLLAPSE_SECONDS * 1000) },
        ]);
        expect(sentIds(server.adapter)).toEqual(["attack:1"]);
    });

    it("counts a push being sent when its key changes as sent then", async () => {
        const first = startServer();
        const second = startServer();
        const target = await player(first.api);
        await first.act(march("attack:1", target.baseId));
        first.adapter?.hold();
        const sending = first.dispatch();
        await vi.waitUntil(() => first.adapter?.started.length === 1, WAIT);

        now = later(1);
        const changedAt = now;
        await first.act(march("attack:1", target.baseId));
        expect(await second.dispatch()).toMatchObject({ sent: 0, postponed: 1 });
        first.adapter?.letGo();
        await sending;

        expect(second.adapter?.started).toEqual([]);
        expect(await intents()).toMatchObject([
            {
                status: "pending",
                due_at: new Date(changedAt.getTime() + COLLAPSE_SECONDS * 1000),
            },
        ]);
    });

    it("counts a push being sent when its key is taken back as sent then", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("attack:1", target.baseId));
        server.adapter?.hold();
        const sending = server.dispatch();
        await vi.waitUntil(() => server.adapter?.started.length === 1, WAIT);

        now = later(1);
        await server.act(march("attack:1", null));
        server.adapter?.letGo();
        await sending;
        now = later(1);
        await server.act(march("attack:1", target.baseId));

        expect(await server.dispatch()).toMatchObject({ sent: 0, postponed: 1 });
    });

    it("counts a push whose claim commits while its key is taken back as sent then", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("attack:1", target.baseId));
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        // The claim holds the push's row and waits for the devices; the take-back waits for that
        // row.
        const [sending, takingBack] = await holder.transaction(async (transaction) => {
            await transaction.execute("lock table notification_devices in access exclusive mode");
            const claim = server.dispatch();
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            const takeBack = server.act(march("attack:1", null));
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            return [claim, takeBack];
        });
        expect(await sending).toMatchObject({ sent: 1 });
        expect(await takingBack).toBe("done");
        now = later(1);
        await server.act(march("attack:1", target.baseId));

        expect(await server.dispatch()).toMatchObject({ sent: 0, postponed: 1 });
    });

    it("doesn't hold the new version back when the send fails: it goes after the retry delay", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("attack:1", target.baseId));

        await failSendDuring(server, async () => {
            now = later(1);
            await server.act(march("attack:1", target.baseId));
            now = later(1);
        });

        now = later(retryDelaySeconds(1) - 1);
        expect(await server.dispatch()).toMatchObject({ sent: 0, postponed: 0 });
        now = later(1);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        // That send counts, as any other does.
        await server.act(march("attack:1", target.baseId));
        expect(await server.dispatch()).toMatchObject({ postponed: 1 });
    });

    it("doesn't hold back a new version that another dispatcher postponed before the send failed", async () => {
        const server = startServer();
        const second = startServer();
        const target = await player(server.api);
        await server.act(march("attack:1", target.baseId));

        await failSendDuring(server, async () => {
            await server.act(march("attack:1", target.baseId));
            expect(await second.dispatch()).toMatchObject({ postponed: 1 });
        });

        expect(await intents()).toMatchObject([
            { status: "pending", attempts: 0, due_at: later(retryDelaySeconds(1)) },
        ]);
    });

    it("keeps the new version's own time when the send fails and that is later", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("attack:1", target.baseId));

        await failSendDuring(server, async () => {
            await server.act(march("attack:1", target.baseId, 40));
        });

        expect(await intents()).toMatchObject([{ status: "pending", due_at: later(40) }]);
        now = later(40);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
    });

    it("doesn't hold back a key taken back while its send failed, and asked for again", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("attack:1", target.baseId));

        await failSendDuring(server, async () => {
            await server.act(march("attack:1", null));
        });
        expect(await intents()).toMatchObject([{ status: "skipped" }]);
        await server.act(march("attack:1", target.baseId));

        expect(await server.dispatch()).toMatchObject({ sent: 1 });
    });

    it("doesn't hold back a version asked for while another dispatcher postpones the one before", async () => {
        const server = startServer();
        const second = startServer();
        const target = await player(server.api);
        await server.act(march("attack:1", target.baseId));

        await failSendDuring(server, async () => {
            await server.act(march("attack:1", target.baseId), march("job:slow", target.baseId));
            // The second dispatcher is busy with another push of the batch, as one may be for 10 s.
            second.adapter?.hold();
            const postponing = second.dispatch();
            await vi.waitUntil(() => second.adapter?.started.length === 1, WAIT);
            await server.act(march("attack:1", target.baseId));
            second.adapter?.letGo();
            await postponing;
        });

        now = later(retryDelaySeconds(1));
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
    });

    it("never deadlocks two actions that change the same keys in opposite orders", async () => {
        const server = startServer();
        const target = await player(server.api);
        // The first action waits before it writes "attack:b", holding the row of "attack:a", until
        // the test lets it go. The second doesn't, or it would wait here and not for a row.
        await database.execute(`
            create function hold_intent() returns trigger language plpgsql as $$ begin
                if pg_try_advisory_xact_lock(8, 8) then
                    perform pg_advisory_xact_lock_shared(7, 7);
                end if;
                return new;
            end $$;
            create trigger hold_intent before insert on notification_intents
                for each row when (new.source_key = 'attack:b') execute function hold_intent();
        `);
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        const results = await holder.transaction(async (transaction) => {
            await transaction.execute("select pg_advisory_xact_lock(7, 7)");
            const first = server.act(
                march("attack:a", target.baseId),
                march("attack:b", target.baseId)
            );
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            const second = server.act(
                march("attack:b", target.baseId),
                march("attack:a", target.baseId)
            );
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            return [first, second];
        });

        expect(await Promise.all(results)).toEqual(["done", "done"]);
        expect((await intents()).map(({ source_key }) => source_key)).toEqual([
            "attack:a",
            "attack:b",
        ]);
    });

    it("takes back several keys in one order too", async () => {
        const server = startServer();
        const target = await player(server.api);
        // Written in the other order, which is the one a query without an order finds them in.
        await server.act(march("attack:b", target.baseId));
        await server.act(march("attack:a", target.baseId));
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        const takingBack = await holder.transaction(async (transaction) => {
            await transaction.execute(
                "select * from notification_intents where source_key = 'attack:a' for update"
            );
            const action = server.act(march("attack:b", null), march("attack:a", null));
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            // It waits for the first key and holds no later one.
            await transaction.execute(
                "select * from notification_intents where source_key = 'attack:b' for update nowait"
            );
            return [action];
        });

        expect(await Promise.all(takingBack)).toEqual(["done"]);
        expect(await intents()).toEqual([]);
    });
});

describe("a failed send", () => {
    it("is tried again with backoff, and dropped after the last try", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        if (!server.adapter) {
            throw new Error("no adapter");
        }
        server.adapter.failures = MAX_SEND_ATTEMPTS;

        for (let attempt = 1; attempt < MAX_SEND_ATTEMPTS; attempt += 1) {
            expect(await server.dispatch()).toMatchObject({ retried: 1 });
            const [row] = await intents();
            expect(row).toMatchObject({ status: "pending", attempts: attempt });
            expect(row.due_at).toEqual(later(retryDelaySeconds(attempt)));
            now = later(retryDelaySeconds(attempt) - 1);
            expect(await server.dispatch()).toMatchObject({ retried: 0 });
            now = later(1);
        }
        expect(await server.dispatch()).toMatchObject({ failed: 1 });

        expect(await intents()).toMatchObject([{ status: "failed", attempts: MAX_SEND_ATTEMPTS }]);
        expect(server.adapter.started).toHaveLength(MAX_SEND_ATTEMPTS);
        expect(server.adapter.sent).toEqual([]);
    });

    it("forgets the devices whose tokens the service says are dead", async () => {
        const server = startServer();
        const target = await player(server.api, "dead-token");
        await server.act(march("job:1", target.baseId));
        server.adapter?.deadTokens.push("dead-token");

        expect(await server.dispatch()).toMatchObject({ sent: 1, deadDevices: 1 });
        const { rows } = await database.execute("select * from notification_devices");
        expect(rows).toEqual([]);
    });

    it("keeps completed outcomes when dead-device cleanup fails", async () => {
        const server = startServer();
        const target = await player(server.api, "dead-token");
        await server.act(march("job:1", target.baseId), march("job:2", target.baseId));
        server.adapter?.deadTokens.push(target.token);
        await database.execute(`
            create function fail_device_cleanup() returns trigger language plpgsql as $$
            begin
                raise exception 'cleanup unavailable';
            end;
            $$;
            create trigger fail_device_cleanup before delete on notification_devices
            for each row execute function fail_device_cleanup()
        `);

        expect(await server.dispatch()).toMatchObject({ sent: 2, deadDevices: 0 });
        expect((await intents()).map(({ status }) => status)).toEqual(["sent", "sent"]);
        now = later(NOTIFICATION_LEASE_MS / 1000);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        expect(server.adapter?.sent).toHaveLength(2);
    });

    it("keeps a device registered again while its push is in flight", async () => {
        const server = startServer();
        const target = await player(server.api, "dead-token");
        await server.act(march("job:1", target.baseId));
        if (!server.adapter) {
            throw new Error("no test adapter");
        }
        const { adapter } = server;
        adapter.deadTokens.push(target.token);
        adapter.hold();
        const sending = server.dispatch();
        try {
            await vi.waitUntil(() => adapter.started.length === 1, WAIT);
            const registered = await server.api.inject({
                method: "PUT",
                url: "/accounts/me/devices/phone",
                headers: target.headers,
                payload: { platform: "android", token: target.token },
            });
            expect(registered.statusCode).toBe(200);
        } finally {
            adapter.letGo();
        }

        expect(await sending).toMatchObject({ sent: 1, deadDevices: 0 });
        const { rows } = await database.execute("select device_id from notification_devices");
        expect(rows).toEqual([{ device_id: "phone" }]);
    });
});

describe("devices", () => {
    it("of a banned account get nothing", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        await server.services.accountAdmin.ban("operator", target.accountId, {
            until: null,
            reasonCode: "spam",
            note: null,
        });

        expect(await server.dispatch()).toMatchObject({ sent: 0, skipped: 1 });
        expect(server.adapter?.started).toEqual([]);
    });

    it("get nothing while their account's deletion waits", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        await server.services.accountDeletions.schedule(target.accountId);

        expect(await server.dispatch()).toMatchObject({ sent: 0, skipped: 1 });
        expect(server.adapter?.started).toEqual([]);
    });

    it("of an ended session get nothing", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        const logout = await server.api.inject({
            method: "POST",
            url: "/auth/logout",
            headers: target.headers,
        });
        expect(logout.statusCode).toBe(204);

        expect(await server.dispatch()).toMatchObject({ sent: 0, skipped: 1 });
    });
});

describe("a deleted account", () => {
    /** Past what the servers' clocks may differ, so that the deletion asked for is due. */
    const DUE_SECONDS = 5;

    it("loses the pushes about its bases, and gets no new one", async () => {
        const server = startServer();
        const target = await player(server.api);
        const other = await player(server.api);
        await server.act(
            march("job:1", target.baseId, 3600),
            march("job:2", other.baseId, 3600),
            march("job:3", target.baseId, 3600)
        );
        await server.services.accountDeletions.schedule(target.accountId);
        now = later(DUE_SECONDS);

        expect(await server.services.accountDeletions.deleteDue()).toMatchObject({
            deletedAccounts: 1,
        });
        expect(await intents()).toMatchObject([{ source_key: "job:2" }]);

        // Its base stays on the map, so others still march there.
        await server.act(march("attack:1", target.baseId), march("attack:2", other.baseId));
        expect((await intents()).map(({ source_key }) => source_key)).toEqual([
            "attack:2",
            "job:2",
        ]);
    });

    it("never deadlocks with an action that changes several of its pushes", async () => {
        const server = startServer();
        const target = await player(server.api);
        // Against the order of the keys, as a deletion that takes them as they come would.
        await server.act(march("job:b", target.baseId, 3600));
        await server.act(march("job:a", target.baseId, 3600));
        await server.services.accountDeletions.schedule(target.accountId);
        now = later(DUE_SECONDS);
        // The action waits, holding "job:a", until the test lets it go.
        await database.execute(`
            create function hold_intent() returns trigger language plpgsql as $$ begin
                perform pg_advisory_xact_lock_shared(7, 7);
                return new;
            end $$;
            create trigger hold_intent after update on notification_intents
                for each row when (new.source_key = 'job:a') execute function hold_intent();
        `);
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        const [acting, deleting] = await holder.transaction(async (transaction) => {
            await transaction.execute("select pg_advisory_xact_lock(7, 7)");
            const action = server.act(
                march("job:a", target.baseId, 60),
                march("job:b", target.baseId, 60)
            );
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            const deletion = server.services.accountDeletions.deleteDue();
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            return [action, deletion];
        });

        expect(await acting).toBe("done");
        expect(await deleting).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await intents()).toEqual([]);
    });

    it("loses its pushes also when its own events change some of them, and another base's stay", async () => {
        let other = "";
        const server = startServer({
            sources: withSessionSource("attack.incoming", ({ payload }) =>
                payload.reason === "deletion"
                    ? [{ cancel: "attack:b" }, ...moved("attack:d", other)]
                    : []
            ),
        });
        const moved = (sourceKey: string, baseId: string) => [
            {
                schedule: {
                    sourceKey,
                    baseId,
                    deliverAt: later(60),
                    data: {},
                },
            },
        ];
        const target = await player(server.api);
        other = (await player(server.api)).baseId;
        await server.act(
            ...["attack:a", "attack:b", "attack:c", "attack:d", "attack:e"].map((key) =>
                march(key, target.baseId)
            ),
            march("attack:bb", other)
        );
        // A sent push outlives a take-back, but not its base's account.
        expect(await server.dispatch()).toMatchObject({ sent: 6 });
        await server.services.accountDeletions.schedule(target.accountId);
        await server.services.sessions.start(target.accountId);
        now = later(DUE_SECONDS);

        expect(await server.services.accountDeletions.deleteDue()).toMatchObject({
            deletedAccounts: 1,
        });

        expect(await intents()).toMatchObject([
            { source_key: "attack:bb", status: "sent" },
            { source_key: "attack:d", status: "pending" },
        ]);
    });

    it("loses its pushes also on a server without an adapter", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId, 3600));
        const without = startServer({ adapter: null });
        await without.services.accountDeletions.schedule(target.accountId);
        now = later(DUE_SECONDS);

        expect(await without.services.accountDeletions.deleteDue()).toMatchObject({
            deletedAccounts: 1,
        });
        expect(await intents()).toEqual([]);
    });

    it("never deadlocks with a logout that changes one of its pushes", async () => {
        const inside = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        let baseId = "";
        const server = startServer({
            sources: withSessionSource("job.done", async ({ payload }) => {
                if (payload.reason === "logout") {
                    inside.resolve();
                    await gate.promise;
                }
                return [{ cancel: `job:${baseId}` }];
            }),
        });
        const target = await player(server.api);
        baseId = target.baseId;
        await server.services.accountDeletions.schedule(target.accountId);
        // Signed in again while the deletion waits.
        const { accessToken } = await server.services.sessions.start(target.accountId);
        await server.act(march(`job:${baseId}`, baseId, 3600));
        now = later(DUE_SECONDS);

        // The logout holds its session, and changes the push once the deletion holds that.
        const leaving = server.api.inject({
            method: "POST",
            url: "/auth/logout",
            headers: { authorization: `Bearer ${accessToken}` },
        });
        void leaving.then(() => {});
        await inside.promise;
        const deleting = server.services.accountDeletions.deleteDue();
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        gate.resolve();

        expect((await leaving).statusCode).toBe(204);
        expect(await deleting).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
    });

    it("takes its pushes and those its events ask for in one order", async () => {
        const server = startServer({
            sources: withSessionSource("job.done", () => [{ cancel: "job:a" }]),
        });
        const target = await player(server.api);
        const other = await player(server.api);
        await server.services.accountDeletions.schedule(target.accountId);
        await server.services.sessions.start(target.accountId);
        const changes = [
            march("job:a", other.baseId, 60),
            march("job:b", other.baseId, 60),
            march("job:c", target.baseId, 60),
        ];
        await server.act(...changes);
        now = later(DUE_SECONDS);
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        // The action holds "job:a" and waits for "job:b"; the deletion holds "job:c" by then.
        const [acting, deleting] = await holder.transaction(async (transaction) => {
            await transaction.execute(
                "select * from notification_intents where source_key = 'job:b' for update"
            );
            const action = server.act(...changes);
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            const deletion = server.services.accountDeletions.deleteDue();
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            return [action, deletion];
        });

        expect(await acting).toBe("done");
        expect(await deleting).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
    });
});

/** A server booted with the pack, whose loop sends; it never checks which pack is active. */
async function booted(contentPackDir: string) {
    const adapter = new FakeNotificationAdapter();
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        clock: { now: () => now },
        notificationAdapter: adapter,
        notificationSources: SOURCES,
        notificationPollMs: 10,
    });
    onTestFinished(() => app.close());
    return adapter;
}

describe("a push of a trigger that the server's pack doesn't enable", () => {
    it("is left for a server of the newer pack, also by a server that hasn't noticed that pack", async () => {
        await activate(packDir);
        const newPack = await packWith("job.done", "scout.incoming");
        const updated = startServer({ pack: newPack });
        const old = startServer();
        const target = await player(updated.api);
        await activate(newPack);
        await updated.act(march("scout:1", target.baseId, -1), march("job:1", target.baseId));

        // It goes on sending what its own pack enables.
        expect(await old.dispatch()).toMatchObject({ sent: 1, skipped: 0 });
        expect(sentIds(old.adapter)).toEqual(["job:1"]);
        expect(await intents()).toMatchObject([
            { source_key: "job:1", status: "sent" },
            { source_key: "scout:1", status: "pending", attempts: 0 },
        ]);

        expect(await updated.dispatch()).toMatchObject({ sent: 1 });
        expect(sentIds(updated.adapter)).toEqual(["scout:1"]);
    });

    it("is ended once due when that pack is the active one, without a claim", async () => {
        await activate(packDir);
        const old = startServer();
        const target = await player(old.api);
        await old.act(march("job:1", target.baseId), march("job:2", target.baseId, 60));
        const newPack = await packWith("scout.incoming");
        const updated = startServer({ pack: newPack });

        // Not yet active, as while it boots.
        expect(await updated.dispatch()).toMatchObject({ skipped: 0 });
        await activate(newPack);
        expect(await updated.dispatch()).toMatchObject({ sent: 0, skipped: 1 });

        expect(await intents()).toMatchObject([
            { source_key: "job:1", status: "skipped", attempts: 0 },
            { source_key: "job:2", status: "pending" },
        ]);
        expect(updated.adapter?.started).toEqual([]);
    });

    it("is left when the newer pack becomes active between the look for it and its end", async () => {
        await activate(packDir);
        const newPack = await packWith("scout.incoming");
        const updated = startServer({ pack: newPack });
        const target = await player(updated.api);
        await updated.act(march("scout:1", target.baseId));
        const connection = connectForTest(databaseUrl, { poolSize: 1 });
        const client = await connection.$client.connect();
        const query = client.query.bind(client);
        let looks = 0;
        Reflect.set(client, "query", async (...sent: Array<unknown>) => {
            const result: unknown = await Reflect.apply(query, client, sent);
            // The first query about these pushes locks them, and the second ends them.
            if (JSON.stringify(sent[0]).includes("trigger <> all")) {
                looks += 1;
                await activate(newPack);
            }
            return result;
        });
        client.release();

        const skipped = await new PgUnitOfWork(connection).run(({ notifications }) =>
            notifications.skipNotEnabled({
                now,
                triggers: ["job.done"],
                packHash: loadPack(packDir).version.hash,
                limit: 10,
            })
        );

        expect({ looks, skipped }).toEqual({ looks: 1, skipped: 0 });
        expect(await updated.dispatch()).toMatchObject({ sent: 1 });
    });

    it("that an action holds is passed over, and the others are ended", async () => {
        const old = startServer();
        const target = await player(old.api);
        await old.act(march("job:1", target.baseId), march("job:2", target.baseId));
        const newPack = await packWith("scout.incoming");
        await activate(newPack);
        const updated = startServer({ pack: newPack });
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        await holder.transaction(async (transaction) => {
            await transaction.execute(
                "select * from notification_intents where source_key = 'job:1' for update"
            );
            expect(await updated.dispatch()).toMatchObject({ skipped: 1 });
        });

        expect(await updated.dispatch()).toMatchObject({ skipped: 1 });
        expect(await intents()).toMatchObject([{ status: "skipped" }, { status: "skipped" }]);
    });

    it("is left by the loop of a booted server until a server of the newer pack sends it", async () => {
        const newPack = await packWith("job.done", "scout.incoming");
        const oldAdapter = await booted(packDir);
        await activate(newPack);
        const other = startServer({ pack: newPack });
        const target = await player(other.api);

        await other.act(march("scout:1", target.baseId, -1));
        await other.act(march("job:1", target.baseId));
        // The pass that sends this one saw the scout's too.
        await vi.waitUntil(() => oldAdapter.sent.length === 1, WAIT);
        expect(sentIds(oldAdapter)).toEqual(["job:1"]);

        const newAdapter = await booted(newPack);
        await vi.waitUntil(() => newAdapter.sent.length === 1, WAIT);
        expect(sentIds(newAdapter)).toEqual(["scout:1"]);
    });
});

describe("two dispatchers", () => {
    it("never send the same push at once, on one server or two", async () => {
        const first = startServer();
        const second = startServer();
        const target = await player(first.api);
        await first.act(march("job:1", target.baseId), march("job:2", target.baseId));
        first.adapter?.hold();

        const sending = first.dispatch();
        await vi.waitUntil(() => first.adapter?.started.length === 2, WAIT);
        expect(await second.dispatch()).toMatchObject({ sent: 0 });
        first.adapter?.letGo();

        expect(await sending).toMatchObject({ sent: 2 });
        expect(second.adapter?.started).toEqual([]);
        expect(await intents()).toMatchObject([{ status: "sent" }, { status: "sent" }]);
    });

    it("send a push again once its claim's lease ran out, and the first outcome counts for nothing", async () => {
        const first = startServer();
        const second = startServer();
        const target = await player(first.api);
        await first.act(march("job:1", target.baseId));
        first.adapter?.hold();
        second.adapter?.hold();

        // As if the first server had died after its claim: its send doesn't end.
        const stuck = first.dispatch();
        await vi.waitUntil(() => first.adapter?.started.length === 1, WAIT);
        now = later(NOTIFICATION_LEASE_MS / 1000 - 1);
        expect(await second.dispatch()).toMatchObject({ sent: 0 });
        now = later(1);
        const retaken = second.dispatch();
        await vi.waitUntil(() => second.adapter?.started.length === 1, WAIT);
        expect(await intents()).toMatchObject([{ status: "sending", attempts: 2 }]);

        // The first ends after all, with the push taken over: its outcome changes nothing.
        if (first.adapter) {
            first.adapter.failures = 1;
        }
        first.adapter?.letGo();
        expect(await stuck).toMatchObject({ retried: 1 });
        expect(await intents()).toMatchObject([{ status: "sending", attempts: 2 }]);
        second.adapter?.letGo();
        expect(await retaken).toMatchObject({ sent: 1 });
        expect(await intents()).toMatchObject([{ status: "sent", attempts: 2 }]);
    });
});

describe("a key changed while its push is being sent", () => {
    it("taken back, is sent once and never again", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        server.adapter?.hold();
        const sending = server.dispatch();
        await vi.waitUntil(() => server.adapter?.started.length === 1, WAIT);

        await server.act(march("job:1", null));
        server.adapter?.letGo();
        await sending;
        now = later(NOTIFICATION_LEASE_MS / 1000);

        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        expect(await intents()).toMatchObject([{ source_key: "job:1", status: "skipped" }]);
        expect(sentIds(server.adapter)).toEqual(["job:1"]);
    });

    it("moved, is sent now, and again at its new time", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        server.adapter?.hold();
        const sending = server.dispatch();
        await vi.waitUntil(() => server.adapter?.started.length === 1, WAIT);

        await server.act(march("job:1", target.baseId, 300));
        server.adapter?.letGo();
        await sending;
        expect(await intents()).toMatchObject([{ status: "pending", due_at: later(300) }]);

        now = later(300);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        expect(sentIds(server.adapter)).toEqual(["job:1", "job:1"]);
    });
});

describe("maintenance", () => {
    it("deletes pushes that ended, or were due and never ended, past the margin", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:sent", target.baseId), march("job:skipped", target.baseId));
        await server.act(
            march("job:due", target.baseId, 1),
            march("job:later", target.baseId, 3600 * 48)
        );
        await server.dispatch();
        await database.execute(`
            update notification_intents set status = 'skipped', last_sent_at = null
            where source_key = 'job:skipped'
        `);
        const prune = () =>
            server.api.inject({
                method: "POST",
                url: "/maintenance/prune",
                headers: { authorization: "Bearer maintenance" },
            });

        now = later(24 * 3600);
        expect((await prune()).json().notifications).toBe(0);
        now = later(1);
        expect((await prune()).json().notifications).toBe(2);
        now = later(2);
        // Due a second after the start, and never sent, as nobody dispatched since.
        await server.act(march("job:due", target.baseId, -(24 * 3600) - 2));
        expect((await prune()).json().notifications).toBe(1);

        expect((await intents()).map(({ source_key }) => source_key)).toEqual(["job:later"]);
    });
});

describe("POST /maintenance/notifications", () => {
    it("sends what is due, for the maintenance token alone", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        const send = (authorization: string) =>
            server.api.inject({
                method: "POST",
                url: "/maintenance/notifications",
                headers: { authorization },
            });

        expect((await send("Bearer wrong")).statusCode).toBe(401);
        const response = await send("Bearer maintenance");

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
            sent: 1,
            skipped: 0,
            postponed: 0,
            retried: 0,
            failed: 0,
            released: 0,
            deadDevices: 0,
        });
    });
});

/** Asks for pushes of a job, after a read, and counts how often it is asked. */
function askingSource() {
    const asked = { times: 0 };
    const source: NotificationSource<"march.dispatched"> = async (event, repositories) => {
        asked.times += 1;
        await repositories.bases.findIdentity(event.payload.baseId);
        return marchesOf("job")(event, repositories);
    };
    return { asked, source };
}

/** The queries of an action that publishes a job, on a server with these sources. */
const queriesOf = async (options: ServerOptions) => {
    const connection = connectForTest(databaseUrl, { poolSize: 1 });
    const client = await connection.$client.connect();
    const queries = vi.spyOn(client, "query");
    client.release();
    const server = startServer({ ...options, connection });
    const target = await player(server.api);
    queries.mockClear();
    await server.act(march("job:1", target.baseId));
    return queries.mock.calls.length;
};

it("writes and takes back many pushes with the queries of a few", async () => {
    const connection = connectForTest(databaseUrl, { poolSize: 1 });
    const client = await connection.$client.connect();
    const queries = vi.spyOn(client, "query");
    client.release();
    const server = startServer({ connection });
    const targets = [await player(server.api), await player(server.api)];
    const count = async (pushes: number, to: (index: number) => string | null) => {
        const marches = Array.from({ length: pushes }, (_, index) =>
            march(`job:${index}`, to(index))
        );
        queries.mockClear();
        await server.act(...marches);
        return queries.mock.calls.length;
    };
    const toBoth = (index: number) => targets[index % 2].baseId;

    const few = { written: await count(2, toBoth), takenBack: await count(2, () => null) };
    expect(await intents()).toEqual([]);
    const written = await count(500, toBoth);
    expect(await intents()).toHaveLength(500);

    expect({ written, takenBack: await count(500, () => null) }).toEqual(few);
    expect(await intents()).toEqual([]);
});

it("takes back more pushes at once than a call may have arguments", async () => {
    const cancels = Array.from({ length: 150_000 }, (_, index) => ({ cancel: `attack:${index}` }));
    const source: NotificationSource<"march.dispatched"> = (event, repositories) =>
        "baseId" in event.payload.target ? marchesOf("attack")(event, repositories) : cancels;
    const server = startServer({ sources: { "attack.incoming": { "march.dispatched": source } } });
    await server.act(march("attack:1", (await player(server.api)).baseId));
    expect(await intents()).toHaveLength(1);

    await server.act(march("attack:1", null));

    expect(await intents()).toEqual([]);
});

describe("a trigger that is off", () => {
    it("costs an action no query, though another trigger hears the same event", async () => {
        const { asked, source } = askingSource();
        const sources = {
            "job.done": { "march.dispatched": source },
            "attack.incoming": SOURCES["attack.incoming"],
        };
        const without = await queriesOf({ sources: {} });

        expect(await queriesOf({ sources, pack: await packWith("attack.incoming") })).toBe(without);
        expect(await queriesOf({ sources, adapter: null })).toBe(without);
        expect(asked.times).toBe(0);
        expect(await intents()).toEqual([]);

        expect(await queriesOf({ sources })).toBeGreaterThan(without);
        expect(asked.times).toBe(1);
        expect(await intents()).toMatchObject([{ source_key: "job:1" }]);
    });

    it("leaves what a server whose pack enables it asked for", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId, 600));
        const old = startServer({ pack: await packWith("attack.incoming") });

        await old.act(march("job:1", target.baseId, 60));

        expect(await intents()).toMatchObject([{ source_key: "job:1", due_at: later(600) }]);
    });
});

/** Asks for a push to the base that sent a march, under a key that starts with `key`. */
const pushOf =
    (key: string): NotificationSource<"march.dispatched"> =>
    ({ payload }) => [
        {
            schedule: {
                sourceKey: `${key}:${payload.marchId}`,
                baseId: payload.baseId,
                deliverAt: payload.arrivesAt,
                data: {},
            },
        },
    ];

it("asks every trigger that hears an event", async () => {
    const server = startServer({
        sources: {
            "attack.incoming": { "march.dispatched": pushOf("a") },
            "job.done": { "march.dispatched": pushOf("b") },
        },
    });
    const target = await player(server.api);

    await server.act({ ...march("1", null), baseId: target.baseId });

    const { rows } = await database.execute(
        "select source_key, trigger from notification_intents order by source_key"
    );
    expect(rows).toEqual([
        { source_key: "a:1", trigger: "attack.incoming" },
        { source_key: "b:1", trigger: "job.done" },
    ]);
});

describe("a notification source that throws", () => {
    const failing: NotificationSources = {
        "job.done": {
            "march.dispatched": (event, repositories) => {
                if (event.payload.marchId.startsWith("bug")) {
                    throw new Error("a bug in the source");
                }
                return marchesOf("job")(event, repositories);
            },
        },
    };

    it("loses its event's pushes alone, and the action goes on", async () => {
        const server = startServer({ sources: failing });
        const target = await player(server.api);

        expect(await server.act(march("bug:1", target.baseId), march("job:1", target.baseId))).toBe(
            "done"
        );

        expect((await intents()).map(({ source_key }) => source_key)).toEqual(["job:1"]);
        expect(server.sourceFailures).toEqual([
            { error: new Error("a bug in the source"), type: "march.dispatched" },
        ]);
    });

    it("fails the action with the error of its query when one failed", async () => {
        const server = startServer({
            sources: {
                "job.done": {
                    "march.dispatched": async (_event, { bases }) => {
                        try {
                            await bases.findIdentity("not a uuid");
                        } catch {
                            throw new Error("the source's own error");
                        }
                        return [];
                    },
                },
            },
        });
        const target = await player(server.api);

        await expect(server.act(march("job:1", target.baseId))).rejects.toThrow(
            "the source's own error"
        );
        expect(server.sourceFailures).toEqual([]);
    });
});

describe("a source that loads a base with an overdue arrival", () => {
    it("makes the action run again once the arrival is processed, and asks once", async () => {
        const kind = testKind();
        let asked = 0;
        const server = startServer({
            arrivalKinds: [kind],
            sources: {
                "job.done": {
                    "march.dispatched": async (event, repositories) => {
                        const { target } = event.payload;
                        asked += 1;
                        if ("baseId" in target) {
                            await repositories.bases.findById(target.baseId);
                        }
                        return marchesOf("job")(event, repositories);
                    },
                },
            },
        });
        const target = await player(server.api);
        await new PgUnitOfWork(database).run((repositories) =>
            addArrival(repositories, testArrival({ dueAt: now, baseIds: [target.baseId] }))
        );

        expect(await server.act(march("job:1", target.baseId))).toBe("done");

        expect(asked).toBe(2);
        expect(kind.applied).toHaveLength(1);
        expect(await intents()).toMatchObject([{ source_key: "job:1", status: "pending" }]);
        expect(server.sourceFailures).toEqual([]);
    });
});

describe("a source whose query fails", () => {
    const waiting: NotificationSources = {
        "job.done": {
            "march.dispatched": async (_event, { alliances }) => {
                await alliances.requestsTo(crypto.randomUUID());
                return [];
            },
        },
    };

    it("on the lock limit fails the action with SERVER_BUSY, also through a query builder", async () => {
        const server = startServer({ sources: waiting, limits: { lockMs: 300 } });
        const target = await player(server.api);
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        await holder.transaction(async (transaction) => {
            await transaction.execute("lock table alliance_join_requests in access exclusive mode");
            await expect(server.act(march("job:1", target.baseId))).rejects.toMatchObject({
                code: "SERVER_BUSY",
            });
        });
        expect(server.sourceFailures).toEqual([]);
    });

    it("on a lost connection fails the action with SERVER_BUSY", async () => {
        const server = startServer({ sources: waiting });
        const target = await player(server.api);
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        await holder.transaction(async (transaction) => {
            await transaction.execute("lock table alliance_join_requests in access exclusive mode");
            // Expected from the start, as it may fail before the query that ends it has answered.
            const refused = expect(server.act(march("job:1", target.baseId))).rejects.toMatchObject(
                { code: "SERVER_BUSY" }
            );
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            await terminateSessions(database, "wait_event_type = 'Lock'");
            await refused;
        });
        expect(server.sourceFailures).toEqual([]);
    });
});

describe("a send", () => {
    it("that outlasts the timeout counts as failed, and what it does later changes nothing", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        const adapter = new FakeNotificationAdapter();
        // It never looks at its signal, and fails late.
        adapter.hold();
        adapter.failures = 1;
        const dispatcher = new NotificationDispatcher(
            loadContentPack(packDir),
            loadPack(packDir).version.hash,
            { now: () => now },
            new PgUnitOfWork(connectForTest(databaseUrl)),
            adapter,
            TEST_AUTH.refreshTokenTtlDays * 24 * 3600 * 1000,
            { sendTimeoutMs: 100 }
        );

        expect(await dispatcher.dispatch()).toMatchObject({ retried: 1 });
        expect(await intents()).toMatchObject([{ status: "pending", attempts: 1 }]);
        adapter.letGo();
        await vi.waitUntil(() => adapter.failures === 0, WAIT);
        await new Promise((resolve) => setImmediate(resolve));

        expect(await intents()).toMatchObject([
            { status: "pending", attempts: 1, due_at: later(retryDelaySeconds(1)) },
        ]);
    });

    it("is saved as sent when an action holds its row a moment, then lets it go", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        server.adapter?.hold();
        const sending = server.dispatch();
        await vi.waitUntil(() => server.adapter?.started.length === 1, WAIT);
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        // As an action that wrote the key and then failed: it holds the row, then rolls back.
        await expect(
            holder.transaction(async (transaction) => {
                await transaction.execute("select * from notification_intents for update");
                server.adapter?.letGo();
                await expectSessions(database, "wait_event_type = 'Lock'", 1);
                throw new Error("the action fails");
            })
        ).rejects.toThrow("the action fails");

        expect(await sending).toMatchObject({ sent: 1 });
        expect(await intents()).toMatchObject([{ status: "sent", attempts: 1 }]);
    });
});

describe("a dispatcher", () => {
    it("claims, sends and saves while maintenance holds the work lock alone", async () => {
        const server = startServer({ limits: { lockMs: 300 } });
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        const maintenance = new PgUnitOfWork(connectForTest(databaseUrl));

        await maintenance.runAlone(async () => {
            expect(await server.dispatch()).toMatchObject({ sent: 1 });
        });

        expect(await intents()).toMatchObject([{ status: "sent", attempts: 1 }]);
    });

    it("starts its lease when its claim runs, not when it waits for its turn", async () => {
        const server = startServer();
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        const adapter = new FakeNotificationAdapter();
        adapter.hold();
        const lane = oneAtATime(new PgUnitOfWork(connectForTest(databaseUrl)));
        const dispatcher = new NotificationDispatcher(
            loadContentPack(packDir),
            loadPack(packDir).version.hash,
            { now: () => now },
            lane,
            adapter,
            TEST_AUTH.refreshTokenTtlDays * 24 * 3600 * 1000
        );

        // As behind a long step of arrivals in the prompt lane.
        const step = Promise.withResolvers<void>();
        const arrivals = lane.run(() => step.promise);
        const sending = dispatcher.dispatch();
        now = later(40);
        step.resolve();
        await arrivals;

        await vi.waitUntil(() => adapter.started.length === 1, WAIT);
        expect(await intents()).toMatchObject([
            { status: "sending", due_at: later(NOTIFICATION_LEASE_MS / 1000) },
        ]);
        adapter.letGo();

        expect(await sending).toMatchObject({ sent: 1 });
    });

    it("saves the rows it waits for before it forgets dead devices, to stay within the lease", async () => {
        const server = startServer();
        const target = await player(server.api, "dead-token");
        await server.act(march("job:1", target.baseId));
        server.adapter?.deadTokens.push("dead-token");
        server.adapter?.hold();
        const sending = server.dispatch();
        await vi.waitUntil(() => server.adapter?.started.length === 1, WAIT);
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        await holder.transaction(async (transaction) => {
            await transaction.execute("select * from notification_intents for update");
            server.adapter?.letGo();
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            expect(await deviceCount()).toBe(1);
        });

        expect(await sending).toMatchObject({ sent: 1, deadDevices: 1 });
        expect(await deviceCount()).toBe(0);
    });
});

describe("a batch", () => {
    it("takes as many queries to claim and save as a single push", async () => {
        const server = startServer();
        const target = await player(server.api);
        const connection = connectForTest(databaseUrl, { poolSize: 1 });
        const dispatcher = new NotificationDispatcher(
            loadContentPack(packDir),
            loadPack(packDir).version.hash,
            { now: () => now },
            new PgUnitOfWork(connection),
            new FakeNotificationAdapter(),
            TEST_AUTH.refreshTokenTtlDays * 24 * 3600 * 1000
        );
        const client = await connection.$client.connect();
        const queries = vi.spyOn(client, "query");
        client.release();
        const queriesFor = async (pushes: number) => {
            const keys = Array.from({ length: pushes }, (_, index) => `job:${index}`);
            await server.act(...keys.map((key) => march(key, target.baseId)));
            queries.mockClear();
            expect(await dispatcher.dispatch()).toMatchObject({ sent: pushes });
            return queries.mock.calls.length;
        };

        const single = await queriesFor(1);
        expect(single).toBeGreaterThan(0);
        // One less than a full batch, after which the pass would claim again.
        expect(await queriesFor(NOTIFICATION_BATCH_SIZE - 1)).toBe(single);
    });

    it("saves each push's own outcome, and leaves those whose key changed meanwhile", async () => {
        const server = startServer();
        const target = await player(server.api);
        const { adapter } = server;
        if (!adapter) {
            throw new Error("no adapter");
        }
        await server.act(march("attack:postponed", target.baseId));
        await server.dispatch();
        const sentAt = now;
        now = later(1);
        await server.act(
            march("attack:failed", target.baseId),
            march("attack:again", target.baseId),
            march("attack:back", target.baseId),
            march("attack:postponed", target.baseId),
            march("attack:sent", target.baseId)
        );
        adapter.fails = ({ data }) =>
            ["attack:failed", "attack:again"].some((marchId) => marchId === data.marchId);
        adapter.hold();
        const sending = server.dispatch();
        await vi.waitUntil(() => adapter.started.length === 5, WAIT);
        await server.act(march("attack:again", target.baseId, 300), march("attack:back", null));
        adapter.letGo();

        expect(await sending).toMatchObject({ sent: 2, retried: 2, postponed: 1 });
        const retryAt = later(retryDelaySeconds(1));
        const windowEnd = new Date(sentAt.getTime() + COLLAPSE_SECONDS * 1000);
        const { rows } = await database.execute(
            `select source_key from notification_intents where last_sent_at is null
             order by source_key`
        );
        expect(rows).toEqual([{ source_key: "attack:again" }, { source_key: "attack:failed" }]);
        expect(await intents()).toMatchObject([
            { source_key: "attack:again", status: "pending", attempts: 0, due_at: later(300) },
            { source_key: "attack:back", status: "skipped" },
            { source_key: "attack:failed", status: "pending", attempts: 1, due_at: retryAt },
            { source_key: "attack:postponed", status: "pending", attempts: 0, due_at: windowEnd },
            { source_key: "attack:sent", status: "sent", attempts: 1 },
        ]);
    });
});

describe("a batch with one row held past the save's wait", () => {
    it("saves the others, and sends only that one again after the lease", async () => {
        const server = startServer();
        const target = await player(server.api, "dead-token");
        const keys = ["job:1", "job:2", "job:3", "job:4", "job:5"];
        await server.act(...keys.map((key) => march(key, target.baseId)));
        server.adapter?.hold();
        server.adapter?.deadTokens.push("dead-token");
        const sending = server.dispatch();
        await vi.waitUntil(() => server.adapter?.started.length === 5, WAIT);
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        await holder.transaction(async (transaction) => {
            await transaction.execute(
                "select * from notification_intents where source_key = 'job:3' for update"
            );
            server.adapter?.letGo();
            await expect(sending).rejects.toMatchObject({ code: "SERVER_BUSY" });
        });

        expect((await intents()).map(({ status }) => status)).toEqual([
            "sent",
            "sent",
            "sending",
            "sent",
            "sent",
        ]);
        const { rows } = await database.execute("select * from notification_devices");
        expect(rows).toEqual([]);
        await server.api.inject({
            method: "PUT",
            url: "/accounts/me/devices/phone",
            headers: target.headers,
            payload: { platform: "android", token: "new-token" },
        });
        now = later(NOTIFICATION_LEASE_MS / 1000);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        expect(server.adapter?.sent).toHaveLength(6);
    });
});

describe("maintenance with a margin of 0", () => {
    it("keeps a push that is due and not sent yet", async () => {
        const server = startServer({ pruneMarginMs: 0 });
        const target = await player(server.api);
        await server.act(march("job:1", target.baseId));
        now = later(3600);

        const prune = await server.api.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });

        expect(prune.json().notifications).toBe(0);
        expect(await intents()).toMatchObject([{ source_key: "job:1", status: "pending" }]);
    });
});

describe("the dispatcher loop", () => {
    it("shares the prompt lane with arrivals, and holds it only to claim and to save", async () => {
        const adapter = new FakeNotificationAdapter();
        const kind = testKind();
        const app = await createApp({
            databaseUrl,
            contentPackDir: packDir,
            authSecret: "test",
            clock: { now: () => now },
            notificationAdapter: adapter,
            notificationSources: SOURCES,
            notificationPollMs: 10,
            arrivalsPollMs: 10,
            arrivalKinds: [kind],
        });
        onTestFinished(() => app.close());
        const other = startServer();
        const target = await player(other.api);
        adapter.hold();
        await other.act(march("job:1", target.baseId));
        await vi.waitUntil(() => adapter.started.length === 1, WAIT);

        // The send is held, and the arrival goes all the same.
        await new PgUnitOfWork(database).run((repositories) =>
            addArrival(repositories, testArrival({ dueAt: now, baseIds: [target.baseId] }))
        );
        await expect.poll(() => kind.applied.length, WAIT).toBe(1);

        adapter.letGo();
        await expect.poll(async () => (await intents())[0]?.status, WAIT).toBe("sent");
    });

    it("doesn't run on a server without an adapter", async () => {
        const server = spawnServer(databaseUrl, {
            CONTENT_PACK: packDir,
            NOTIFICATIONS_POLL_SECONDS: "0.01",
            EVENT_FREEZE_POLL_SECONDS: "5",
        });
        await server.listening();

        const lines = () =>
            server
                .output()
                .split("\n")
                .filter((text) => text.includes('"msg":"background work"'));
        await vi.waitUntil(() => lines().length > 0, WAIT);
        expect(JSON.parse(lines()[0])).toMatchObject({
            loops: ["active pack check", "event freezing"],
            notifications: "off, as there is no notification adapter",
        });
    });

    it("sends on its own, and a server that stops saves what it was sending", async () => {
        const adapter = new FakeNotificationAdapter();
        const app = await createApp({
            databaseUrl,
            contentPackDir: packDir,
            authSecret: "test",
            clock: { now: () => now },
            notificationAdapter: adapter,
            notificationSources: SOURCES,
            notificationPollMs: 10,
        });
        let closed = false;
        onTestFinished(() => (closed ? undefined : app.close()));
        // After the server's own: once this runs, the loop has been told to stop.
        const stopping = Promise.withResolvers<void>();
        app.addHook("preClose", async () => stopping.resolve());
        const other = startServer();
        const target = await player(other.api);

        await other.act(march("job:1", target.baseId));
        await vi.waitUntil(() => adapter.sent.length === 1, WAIT);

        adapter.hold();
        await other.act(march("job:2", target.baseId));
        await vi.waitUntil(() => adapter.started.length === 2, WAIT);
        const closing = app.close().then(() => (closed = true));
        await stopping.promise;
        adapter.letGo();
        await closing;

        expect(await intents()).toMatchObject([{ status: "sent" }, { status: "sent" }]);
    });

    it.each(["loop", "route"])(
        "saves what it was sending in its %s when its server's pack is outdated meanwhile",
        async (from) => {
            const adapter = new FakeNotificationAdapter();
            const config = { databaseUrl, authSecret: "test", clock: { now: () => now } };
            const old = await createApp({
                ...config,
                contentPackDir: packDir,
                packActiveCheckMs: 10,
                maintenanceToken: "maintenance",
                notificationAdapter: adapter,
                notificationSources: SOURCES,
                notificationPollMs: from === "loop" ? 10 : undefined,
            });
            onTestFinished(() => old.close());
            const other = startServer();
            const target = await player(other.api);
            await other.act(march("job:1", target.baseId));
            adapter.hold();
            const answer =
                from === "route"
                    ? old.inject({
                          method: "POST",
                          url: "/maintenance/notifications",
                          headers: { authorization: "Bearer maintenance" },
                      })
                    : null;
            void answer?.then(() => {});
            await vi.waitUntil(() => adapter.started.length === 1, WAIT);

            const newPack = await copyFixturePack();
            onTestFinished(() => rm(newPack, { force: true, recursive: true }));
            const current = await createApp({ ...config, contentPackDir: newPack });
            onTestFinished(() => current.close());
            const isReady = async () => (await old.inject({ url: "/ready" })).statusCode;
            await expect.poll(isReady, WAIT).toBe(503);
            // Asked for once the server is outdated: it claims nothing more.
            await other.act(march("job:2", target.baseId));
            adapter.letGo();

            await expect.poll(async () => (await intents())[0].status, WAIT).toBe("sent");
            expect((await answer)?.json().error).toBe(answer ? "PACK_OUTDATED" : undefined);
            await old.close();
            expect(await intents()).toMatchObject([
                { status: "sent", attempts: 1 },
                { status: "pending", attempts: 0 },
            ]);
            expect(adapter.started).toHaveLength(1);
        }
    );

    it("gives back what it claimed and hasn't started to send when the server stops", async () => {
        const adapter = new FakeNotificationAdapter();
        const app = await createApp({
            databaseUrl,
            contentPackDir: packDir,
            authSecret: "test",
            clock: { now: () => now },
            notificationAdapter: adapter,
            notificationSources: SOURCES,
            notificationPollMs: 10,
        });
        let closed = false;
        onTestFinished(() => (closed ? undefined : app.close()));
        const stopping = Promise.withResolvers<void>();
        app.addHook("preClose", async () => stopping.resolve());
        const other = startServer();
        const target = await player(other.api);
        const holder = connectForTest(databaseUrl, { poolSize: 1 });

        // The loop claims the push, then waits for the devices until the server is stopping.
        await holder.transaction(async (transaction) => {
            await transaction.execute("lock table notification_devices in access exclusive mode");
            await other.act(march("job:1", target.baseId));
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            void app.close().then(() => (closed = true));
            await stopping.promise;
        });
        await vi.waitUntil(() => closed, WAIT);

        expect(adapter.started).toEqual([]);
        expect(await intents()).toMatchObject([{ status: "pending", attempts: 0, due_at: now }]);
    });
});
