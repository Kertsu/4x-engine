import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import {
    addSeconds,
    EventDefinitionSchema,
    recordFact,
    type ContentPack,
    type Repositories,
} from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack, type AppConfig } from "../src/app.js";
import { createAccount, type TestAccount } from "./accounts.js";
import { addArrival, testArrival, testKind } from "./arrival-kinds.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ADMIN = { authorization: "Bearer admin" };
const MAINTENANCE = { authorization: "Bearer maintenance" };

/** The lock at which the test holds a base's save, and then lets it go on. */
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

/** A player whose one action, using a token, scores in both windows. */
async function tokenPlayer(app: FastifyInstance) {
    const account = await createAccount(app);
    const id = await found(app, account);
    await database.execute(`update bases set items = '{"token": 1}' where id = '${id}'`);

    return {
        useToken: () =>
            app.inject({
                method: "POST",
                url: `/bases/${id}/items/token/use`,
                headers: account.headers,
                payload: {},
            }),
    };
}

/**
 * Opens a window of each event, which nothing has scored in. Returns the building whose upgrades
 * score in the window with the higher id first, then the other: a save of a base with the first
 * and then one with the second goes against the order of the ids. The definitions are stored
 * already, so works wait for each other only at the windows.
 */
async function openWindows(app: FastifyInstance): Promise<[string, string]> {
    const windows: Array<{ id: string; buildingId: string }> = [];
    for (const [buildingId, event] of [
        ["mine", mineEvent],
        ["mill", millEvent],
    ] as const) {
        const { id: templateId, durationSeconds: _durationSeconds, ...definition } = event;
        await new PgUnitOfWork(database).run(({ events }) =>
            events.takeSnapshot(`earlier ${templateId}`, EventDefinitionSchema.parse(definition))
        );
        const response = await app.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: ADMIN,
            payload: { templateId, startsAt: now.toISOString() },
        });
        expect(response.statusCode).toBe(201);
        windows.push({ id: response.json<{ id: string }>().id, buildingId });
    }
    const [low, high] = windows.toSorted((left, right) => (left.id < right.id ? -1 : 1));

    return [high.buildingId, low.buildingId];
}

/** Holds the save of this base where it writes its points, until the returned function runs. */
async function holdPointsOf(baseId: string): Promise<() => Promise<unknown>> {
    await database.execute(`
        create function wait_at_gate() returns trigger language plpgsql as $$ begin
            perform pg_advisory_xact_lock_shared(${GATE});
            return new;
        end $$;
        create trigger wait_at_gate before insert on event_progress
            for each row when (new.base_id = '${baseId}') execute function wait_at_gate();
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

const heldAtGate = () => expectSessions(database, "wait_event = 'advisory'", 1);

/** Waits until one work waits for a window's definition that another has taken. */
const waitsForDefinition = () =>
    expectSessions(
        database,
        "wait_event_type = 'Lock' and query like 'insert into \"event_window_definitions\"%'",
        1
    );

/** The points of every base in every window, most first. */
async function points(): Promise<Array<number>> {
    const { rows } = await database.execute<{ points: number }>(
        "select points::int as points from event_progress order by points desc"
    );
    return rows.map((row) => row.points);
}

it("lets an arrival of two bases and a player's action first score in the same windows", async () => {
    const upgraded = new Map<string, string>();
    const kind = testKind({
        changeBase: (base, { arrival }) =>
            recordFact(pack, base, {
                kind: "building.upgraded",
                occurredAt: arrival.dueAt,
                attributes: { buildingId: upgraded.get(base.id)!, slot: 0, level: 1 },
                allianceId: null,
                worldId: base.homeWorldId,
            }),
    });
    const app = await boot({ arrivalKinds: [kind] });
    const accounts = [await createAccount(app), await createAccount(app)];
    const bases = new Map<string, TestAccount>();
    for (const account of accounts) {
        bases.set(await found(app, account), account);
    }
    const player = await tokenPlayer(app);
    const buildings = await openWindows(app);
    // Saved in this order, so the window with the higher id comes first.
    const baseIds = [...bases.keys()].toSorted();
    baseIds.forEach((id, index) => upgraded.set(id, buildings[index]));
    await new PgUnitOfWork(database).run((repositories) =>
        addArrival(repositories, testArrival({ dueAt: now, baseIds }))
    );
    const release = await holdPointsOf(baseIds[0]);

    // Catching up applies the arrival, which has saved nothing of its second base yet.
    const reading = app.inject({
        url: `/bases/${baseIds[0]}`,
        headers: bases.get(baseIds[0])!.headers,
    });
    await heldAtGate();
    const acting = player.useToken();
    await waitsForDefinition();
    await release();

    expect((await reading).statusCode).toBe(200);
    expect((await acting).statusCode).toBe(200);
    expect(kind.applied).toHaveLength(1);
    expect(await points()).toEqual([1, 1, 1, 1]);
});

it("lets an account's deletion and a player's action first score in the same windows", async () => {
    const app = await boot();
    const opened = await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
    expect(opened.statusCode).toBe(201);
    // As a deletion takes the account's bases: by their worlds' numbers.
    const { rows: worlds } = await database.execute<{ id: string }>(
        "select id from worlds order by number"
    );
    const account = await createAccount(app);
    const player = await tokenPlayer(app);
    const buildings = await openWindows(app);
    const baseIds: Array<string> = [];
    for (const [index, { id: worldId }] of worlds.entries()) {
        const baseId = await found(app, account, worldId);
        const built = await app.inject({
            method: "POST",
            url: `/bases/${baseId}/builds`,
            headers: { ...account.headers, "idempotency-key": randomUUID() },
            payload: { buildingId: buildings[index] },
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
    const acting = player.useToken();
    await waitsForDefinition();
    await release();

    expect((await deleting).json()).toMatchObject({
        deletedAccounts: 1,
        failedAccountDeletions: 0,
    });
    expect((await acting).statusCode).toBe(200);
    expect(await points()).toEqual([1, 1, 1, 1]);
});

it("takes a save's definitions before it writes a row that other work may wait for", async () => {
    const app = await boot();
    const [baseId, otherId] = [
        await found(app, await createAccount(app)),
        await found(app, await createAccount(app)),
    ];
    const [buildingId] = await openWindows(app);
    /** The base as an upgrade that scores in the window leaves it, with the same new name. */
    const changed = async ({ bases }: Repositories, id: string) => {
        const base = (await bases.findByIdForUpdate(id))!;
        const scored = recordFact(pack, base, {
            kind: "building.upgraded",
            occurredAt: now,
            attributes: { buildingId, slot: 0, level: 1 },
            allianceId: null,
            worldId: base.homeWorldId,
        });
        return { ...scored, profile: { ...base.profile, name: "Same Name" } };
    };

    let other: Promise<unknown> | undefined;
    await new PgUnitOfWork(database).run(async (repositories) => {
        const base = await changed(repositories, baseId);
        // As work that saves several bases does.
        await repositories.bases.takeEventSnapshots([base]);
        other = new PgUnitOfWork(database)
            .run(async (theirs) => theirs.bases.update(await changed(theirs, otherId)))
            .catch((error: unknown) => error);
        await waitsForDefinition();
        // Would wait for the other one's name, which waits for this definition.
        await repositories.bases.update(base);
    });

    expect(await other).toMatchObject({ code: "NAME_TAKEN" });
    expect(await points()).toEqual([1]);
});
