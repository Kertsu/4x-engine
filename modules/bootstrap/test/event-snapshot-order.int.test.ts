import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { DomainEventBus } from "@4x-engine/application";
import {
    addSeconds,
    EventDefinitionSchema,
    recordFact,
    type Base,
    type ContentPack,
    type EventDefinition,
} from "@4x-engine/core";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack, type AppConfig } from "../src/app.js";
import { createAccount, type TestAccount } from "./accounts.js";
import { addArrival, testArrival, testKind } from "./arrival-kinds.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "operator" };
const MAINTENANCE = { authorization: "Bearer maintenance" };

/** The lock at which the test holds a work in the middle, and then lets it go on. */
const GATE = 7_000_001;

/** Two events that a used token scores in, and each one building's upgrades as well. */
const [mineEvent, millEvent] = ["mine", "mill"].map((buildingId) => ({
    id: `${buildingId}-event`,
    durationSeconds: 3600,
    rules: [
        { on: "item.used", points: 1 },
        { on: "building.upgraded", where: { buildingId }, points: 1 },
    ],
    tiers: [{ points: 5, reward: { resources: { food: 1 } } }],
}));

const level = { buildSeconds: 1 };
const packFiles = {
    base: { grants: { marches: 1, marchSize: 5 } },
    map: { width: 20, height: 20, secondsPerTile: 10, baseSize: 2, spawns: [], nodes: [] },
    units: [
        {
            id: "unit",
            trainCost: {},
            trainSeconds: 1,
            trainedIn: "mine",
            stats: { hp: 10, atk: 10, def: 10, load: 10 },
        },
    ],
    resources: [{ id: "food", defaultStorage: 1000, starting: 0 }],
    buildings: ["mine", "mill"].map((id) => ({ id, levels: [level] })),
    items: [{ id: "token", effect: { type: "resources", amounts: { food: 1 } } }],
    events: [mineEvent, millEvent],
};

let now: Date;
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let pack: ContentPack;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    now = new Date("2026-05-01T00:00:00Z");
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

async function boot(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const directory = await createPack(packFiles);
    try {
        pack = loadContentPack(directory);
        const app = await createApp({
            databaseUrl,
            authSecret: "test",
            contentPackDir: directory,
            clock: { now: () => now },
            adminToken: "admin",
            maintenanceToken: "maintenance",
            accountDeletionGraceDays: 0,
            ...config,
        });
        onTestFinished(() => app.close());
        return app;
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function found(app: FastifyInstance, { headers }: TestAccount, worldId?: string) {
    const payload = worldId ? { worldId } : {};
    const response = await app.inject({ method: "POST", url: "/bases", headers, payload });
    expect(response.statusCode, response.body).toBe(201);

    return response.json<{ id: string }>().id;
}

/** A player whose action of using a token scores in both windows. */
async function tokenPlayer(app: FastifyInstance) {
    const account = await createAccount(app);
    const id = await found(app, account);
    await database.execute(`update bases set items = '{"token": 1}' where id = '${id}'`);

    return {
        id,
        useToken: () =>
            app.inject({
                method: "POST",
                url: `/bases/${id}/items/token/use`,
                headers: account.headers,
                payload: {},
            }),
    };
}

/** A window that nothing has scored in, and the building whose upgrades score in it. */
type OpenWindow = { id: string; buildingId: string; definition: EventDefinition };

/**
 * Opens a window of each event, and returns the one with the higher id first: a work that takes
 * their definitions base by base, the first of which scores in the first, goes against the order
 * of the ids. The definitions are stored already, so works wait for each other only at the
 * windows.
 */
async function openWindows(app: FastifyInstance): Promise<[OpenWindow, OpenWindow]> {
    const windows: Array<OpenWindow> = [];
    for (const [buildingId, event] of [
        ["mine", mineEvent],
        ["mill", millEvent],
    ] as const) {
        const { id: templateId, durationSeconds: _durationSeconds, ...fields } = event;
        const definition = EventDefinitionSchema.parse(fields);
        await new PgUnitOfWork(database).run(({ events }) =>
            events.takeSnapshot(`earlier ${templateId}`, definition)
        );
        const response = await app.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: ADMIN,
            payload: { templateId, startsAt: now.toISOString() },
        });
        expect(response.statusCode).toBe(201);
        windows.push({ id: response.json<{ id: string }>().id, buildingId, definition });
    }
    const [low, high] = windows.toSorted((left, right) => (left.id < right.id ? -1 : 1));

    return [high, low];
}

/** Holds every work right after it does `event` to such a row, until the returned function runs. */
async function holdAfter(
    event: "insert" | "delete",
    table: string,
    condition: string
): Promise<() => Promise<unknown>> {
    await database.execute(`
        create function wait_at_gate() returns trigger language plpgsql as $$ begin
            perform pg_advisory_xact_lock_shared(${GATE});
            return null;
        end $$;
        create trigger wait_at_gate after ${event} on ${table}
            for each row when (${condition}) execute function wait_at_gate();
    `);
    const holder = await database.$client.connect();
    await holder.query(`select pg_advisory_lock(${GATE})`);
    let released = false;
    const release = async () => {
        if (!released) {
            released = true;
            await holder.query(`select pg_advisory_unlock(${GATE})`);
            holder.release();
        }
    };
    onTestFinished(release);

    return release;
}

const holdPointsOf = (baseId: string) =>
    holdAfter("insert", "event_progress", `new.base_id = '${baseId}'`);

const heldAtGate = () => expectSessions(database, "wait_event = 'advisory'", 1);

/** Waits until `count` works wait for a window's definition that another transaction has taken. */
const waitForDefinition = (count: number) =>
    expectSessions(
        database,
        "wait_event_type = 'Lock' and query like 'insert into \"event_window_definitions\"%'",
        count
    );

/** The points of every base in every window, most first. */
async function points(): Promise<Array<number>> {
    const { rows } = await database.execute<{ points: number }>(
        "select points::int as points from event_progress order by points desc"
    );
    return rows.map((row) => row.points);
}

/** An arrival of two new bases, of which each one's upgrade scores in one of the windows. */
async function arrivalOfTwo(options: Partial<AppConfig> = {}) {
    const upgraded = new Map<string, string>();
    const kind = testKind({
        changeBase: (base, { arrival }) => {
            const buildingId = upgraded.get(base.id);
            return buildingId ? withUpgrade(base, buildingId, arrival.dueAt) : base;
        },
    });
    const app = await boot({ arrivalKinds: [kind], ...options });
    const accounts = new Map<string, TestAccount>();
    for (const account of [await createAccount(app), await createAccount(app)]) {
        accounts.set(await found(app, account), account);
    }
    const player = await tokenPlayer(app);
    const windows = await openWindows(app);
    // Saved in this order, so the window with the higher id comes first.
    const baseIds = [...accounts.keys()].toSorted();
    const { headers } = accounts.get(baseIds[0])!;

    return {
        app,
        kind,
        player,
        windows,
        baseIds,
        add: (ids = baseIds) => {
            ids.forEach((id, index) => upgraded.set(id, windows[index].buildingId));
            return addDue(ids, now);
        },
        /** Catches the first base up, which applies the arrival. */
        read: () => app.inject({ url: `/bases/${baseIds[0]}`, headers }),
    };
}

/** Adds an arrival of these bases, due at `dueAt`. */
const addDue = (baseIds: Array<string>, dueAt: Date) =>
    new PgUnitOfWork(database).run((repositories) =>
        addArrival(repositories, testArrival({ dueAt, baseIds }))
    );

/** The base after an upgrade of this building, which scores in its window. */
const withUpgrade = (base: Base, buildingId: string, occurredAt: Date) =>
    recordFact(pack, base, {
        kind: "building.upgraded",
        occurredAt,
        attributes: { buildingId, slot: 0, level: 1 },
        allianceId: null,
        worldId: base.homeWorldId,
    });

it("lets a player's action score first in a window while an arrival of two bases is saved", async () => {
    const { kind, player, baseIds, add, read } = await arrivalOfTwo();
    await add();
    const release = await holdPointsOf(baseIds[0]);

    // It has saved the points of its first base, and its second base not yet.
    const reading = read();
    await heldAtGate();
    expect((await player.useToken()).statusCode).toBe(200);
    await release();

    expect((await reading).statusCode).toBe(200);
    expect(kind.applied).toHaveLength(1);
    expect(await points()).toEqual([1, 1, 1, 1]);
});

it("takes the definitions of all bases of an arrival in the order every work does", async () => {
    const { player, windows, add, read } = await arrivalOfTwo();
    await add();
    const [high, low] = windows;

    let reading: ReturnType<typeof read> | undefined;
    let acting: ReturnType<typeof player.useToken> | undefined;
    await new PgUnitOfWork(database).run(async ({ events }) => {
        await events.takeSnapshot(low.id, low.definition);
        reading = read();
        acting = player.useToken();
        await waitForDefinition(2);
        // Neither holds this one while it waits for the other, or Postgres would fail someone.
        await events.takeSnapshot(high.id, high.definition);
    });

    expect((await reading!).statusCode).toBe(200);
    expect((await acting!).statusCode).toBe(200);
    expect(await points()).toEqual([1, 1, 1, 1]);
});

it("leaves an arrival whose window's definition is held for later, and applies the others", async () => {
    // A request, and work that isn't an arrival, would wait for it for as long as the test.
    const patient = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000 };
    const { app, kind, player, windows, baseIds, add } = await arrivalOfTwo({
        databaseLimits: patient,
        arrivalsPollMs: 20,
    });
    const [{ id, definition }] = windows;

    let acting: ReturnType<typeof player.useToken> | undefined;
    let held = "";
    await new PgUnitOfWork(database).run(async ({ events }) => {
        await events.takeSnapshot(id, definition);
        acting = player.useToken();
        await waitForDefinition(1);
        held = await add([baseIds[0]]);
        await waitForDefinition(2);
        const unrelated = await addDue([baseIds[1]], now);

        const isListed = async (arrivalId: string) =>
            (await database.select({ id: schema.arrivals.id }).from(schema.arrivals)).some(
                (row) => row.id === arrivalId
            );
        await expect.poll(() => isListed(unrelated), WAIT).toBe(false);
        expect(await isListed(held)).toBe(true);
        // Waiting for it is no failure.
        expect(await database.select().from(schema.arrivals)).toMatchObject([
            { id: held, tries: 0, failures: 0, failedAt: null },
        ]);
    });

    expect((await acting!).statusCode).toBe(200);
    await expect.poll(points, WAIT).toEqual([1, 1, 1]);
    await app.close();
    expect(kind.applied.at(-1)).toBe(held);
});

it("lets a defender score first in a window while its attacker's recall is saved", async () => {
    const app = await boot();
    const account = await createAccount(app);
    const attacker = await found(app, account);
    const defender = await tokenPlayer(app);
    await openWindows(app);
    const post = (url: string, payload: object) =>
        app.inject({
            method: "POST",
            url: `/bases/${attacker}/${url}`,
            headers: account.headers,
            payload,
        });
    await database.execute(`update bases set units = '{"unit": 1}' where id = '${attacker}'`);
    const sent = await post("marches", { baseId: defender.id, army: { unit: 1 } });
    expect(sent.statusCode, sent.body).toBe(201);
    const [march] = sent.json<{ marches: Array<{ id: string; arrivesAt: string }> }>().marches;
    // Finishes on the way, so the recall is the attacker's first save with points.
    const built = await post("builds", { buildingId: "mine" });
    expect(built.statusCode, built.body).toBe(201);
    const release = await holdAfter("delete", "base_attacks", `old.march_id = '${march.id}'`);

    // At the last moment, with the attack's row gone and the attacker's base not saved yet. It
    // holds the defender's base too, whose own save waits for it.
    now = new Date(new Date(march.arrivesAt).getTime() - 1);
    const recalling = post(`marches/${march.id}/recall`, {});
    await heldAtGate();
    now = new Date(march.arrivesAt);
    const acting = defender.useToken();
    await expectSessions(
        database,
        "wait_event_type = 'Lock' and query like '%from \"bases\"%for update'",
        1
    );
    await release();

    expect((await recalling).statusCode).toBe(200);
    expect((await acting).statusCode).toBe(200);
    expect(await points()).toEqual([1, 1, 1]);
});

it("lets a player's action score first in a window while another's before-commit work runs", async () => {
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const domainEvents = new DomainEventBus(() => {});
    domainEvents.listen("march.dispatched", (_event, { beforeCommit }) =>
        beforeCommit(async () => {
            reached.resolve();
            await gate.promise;
        })
    );
    const app = await boot({ domainEvents });
    const account = await createAccount(app);
    const attacker = await found(app, account);
    const target = await found(app, await createAccount(app));
    const player = await tokenPlayer(app);
    await openWindows(app);
    const post = (url: string, payload: object) =>
        app.inject({
            method: "POST",
            url: `/bases/${attacker}/${url}`,
            headers: account.headers,
            payload,
        });
    await database.execute(`update bases set units = '{"unit": 1}' where id = '${attacker}'`);
    const built = await post("builds", { buildingId: "mine" });
    expect(built.statusCode, built.body).toBe(201);
    // The upgrade has finished, so sending the march saves its points.
    now = addSeconds(now, 60);

    const sending = post("marches", { baseId: target, army: { unit: 1 } });
    await reached.promise;
    const acting = await player.useToken();
    gate.resolve();

    expect(acting.statusCode, acting.body).toBe(200);
    expect((await sending).statusCode).toBe(201);
    expect(await points()).toEqual([1, 1, 1]);
});

it("lets a player's action score first in a window while an account of two bases is deleted", async () => {
    const app = await boot();
    const opened = await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
    expect(opened.statusCode).toBe(201);
    // As a deletion takes the account's bases: by their worlds' numbers.
    const { rows: worlds } = await database.execute<{ id: string }>(
        "select id from worlds order by number"
    );
    const account = await createAccount(app);
    const player = await tokenPlayer(app);
    const windows = await openWindows(app);
    const baseIds: Array<string> = [];
    for (const [index, { id: worldId }] of worlds.entries()) {
        const baseId = await found(app, account, worldId);
        const built = await app.inject({
            method: "POST",
            url: `/bases/${baseId}/builds`,
            headers: { ...account.headers, "idempotency-key": randomUUID() },
            payload: { buildingId: windows[index].buildingId },
        });
        expect(built.statusCode, built.body).toBe(201);
        baseIds.push(baseId);
    }
    expect(baseIds).toHaveLength(2);
    const asked = await app.inject({
        method: "POST",
        url: "/accounts/me/deletion",
        headers: account.headers,
    });
    expect(asked.statusCode).toBe(201);
    // The upgrades have finished, and the deletion is due on every server's clock.
    now = addSeconds(now, 60);
    const release = await holdPointsOf(baseIds[0]);

    const deleting = app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: MAINTENANCE,
    });
    await heldAtGate();
    expect((await player.useToken()).statusCode).toBe(200);
    await release();

    expect((await deleting).json()).toMatchObject({
        deletedAccounts: 1,
        failedAccountDeletions: 0,
    });
    expect(await points()).toEqual([1, 1, 1, 1]);
});
