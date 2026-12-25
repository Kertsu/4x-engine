import { rm } from "node:fs/promises";

import { EventDefinitionSchema, MS_PER_HOUR } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "operator" };
const MAINTENANCE = { authorization: "Bearer maintenance" };

/** What the event was when its first windows ran: 1 point a use, a tier at 2, food for first. */
const before = {
    id: "sprint",
    durationSeconds: 3600,
    rules: [{ on: "item.used", points: 1 }],
    tiers: [{ points: 2, reward: { resources: { food: 5 } } }],
    rankRewards: { personal: [{ from: 1, to: 1, reward: { resources: { food: 3 } } }] },
};

/** What a patch made of it: 10 points a use, another tier and prize, and prizes that expire. */
const after = {
    ...before,
    rules: [{ on: "item.used", points: 10 }],
    tiers: [{ points: 5, reward: { resources: { food: 9 } } }],
    rankRewards: { personal: [{ from: 1, to: 1, reward: { resources: { food: 4 } } }] },
    prizeExpiresDays: 3,
};

/** `before` as a window's snapshot holds it. */
const { id: _id, durationSeconds: _duration, ...beforeFields } = before;
const beforeDefinition = EventDefinitionSchema.parse(beforeFields);

let now = new Date("2026-05-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

/** A server on the database whose pack has this event template. */
async function boot(databaseUrl: string, template: object): Promise<FastifyInstance> {
    const directory = await createPack({
        resources: [{ id: "food", defaultStorage: 1000, starting: 0 }],
        buildings: [],
        items: [{ id: "token", effect: { type: "resources", amounts: { food: 1 } } }],
        events: [template],
    });
    try {
        const app = await createApp({
            databaseUrl,
            authSecret: "test",
            contentPackDir: directory,
            clock: { now: () => now },
            adminToken: "admin",
            maintenanceToken: "maintenance",
        });
        onTestFinished(() => app.close());
        return app;
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function database() {
    const databaseUrl = await postgres.createDatabase();
    const connection = connect(databaseUrl);
    onTestFinished(() => connection.close());

    return { databaseUrl, db: connection.db };
}

type Player = { id: string; headers: { authorization: string } };

/** A base with plenty of tokens to use. */
async function found(app: FastifyInstance, db: Awaited<ReturnType<typeof database>>["db"]) {
    const { headers } = await createAccount(app);
    const response = await app.inject({ method: "POST", url: "/bases", headers });
    expect(response.statusCode).toBe(201);
    const { id } = response.json<{ id: string }>();
    await db.execute(`update bases set items = '{"token": 100}' where id = '${id}'`);

    return { id, headers };
}

/** Uses one token, which scores in every running window. */
async function useToken(app: FastifyInstance, player: Player) {
    const response = await app.inject({
        method: "POST",
        url: `/bases/${player.id}/items/token/use`,
        headers: player.headers,
        payload: {},
    });
    expect(response.statusCode).toBe(200);
}

async function openWindow(app: FastifyInstance): Promise<string> {
    const response = await app.inject({
        method: "POST",
        url: "/admin/event-windows",
        headers: ADMIN,
        payload: { templateId: "sprint", startsAt: now.toISOString() },
    });
    expect(response.statusCode).toBe(201);

    return response.json<{ id: string }>().id;
}

/** A schedule of one window every two hours, from now; returns the id of the first. */
async function openSchedule(app: FastifyInstance): Promise<string> {
    const response = await app.inject({
        method: "POST",
        url: "/admin/event-schedules",
        headers: ADMIN,
        payload: {
            templateId: "sprint",
            anchorAt: now.toISOString(),
            periodSeconds: 7200,
            slots: [{ offsetSeconds: 0 }],
        },
    });
    expect(response.statusCode).toBe(201);

    return `${response.json<{ id: string }>().id}:${now.toISOString()}`;
}

type EventJson = {
    eventId: string;
    points: number;
    tiers: Array<{ points: number; reward: unknown; reached: boolean; claimed: boolean }>;
};

async function eventsOf(app: FastifyInstance, player: Player): Promise<Map<string, EventJson>> {
    const response = await app.inject({
        url: `/bases/${player.id}/events`,
        headers: player.headers,
    });
    expect(response.statusCode).toBe(200);
    const { events } = response.json<{ events: Array<EventJson> }>();

    return new Map(events.map((event) => [event.eventId, event]));
}

it("keeps a running window's rules, tiers and prizes through a patch; the next gets the new", async () => {
    const { databaseUrl, db } = await database();
    const first = await boot(databaseUrl, before);
    const player = await found(first, db);
    const oneOff = await openWindow(first);
    const scheduled = await openSchedule(first);
    await useToken(first, player);
    await first.close();

    const patched = await boot(databaseUrl, after);
    await useToken(patched, player);

    // Scored by the old rules, shown and claimed by the old tiers.
    const running = await eventsOf(patched, player);
    for (const windowId of [oneOff, scheduled]) {
        expect(running.get(windowId)).toMatchObject({
            points: 2,
            tiers: [{ points: 2, reward: before.tiers[0].reward, reached: true }],
        });
    }
    const claimed = await patched.inject({
        method: "POST",
        url: `/bases/${player.id}/events/${oneOff}/claim`,
        headers: player.headers,
        payload: { tier: 0 },
    });
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json()).toMatchObject({ resources: { food: 5 } });

    // A window that starts after the patch runs by the new rules.
    const next = await openWindow(patched);
    await useToken(patched, player);
    expect((await eventsOf(patched, player)).get(next)).toMatchObject({
        points: 10,
        tiers: [{ points: 5, reward: after.tiers[0].reward, reached: true }],
    });
    // Two definitions: the old one, shared by both old windows, and the new one.
    const { rows } = await db.execute<{ windows: number }>(`
        select count(*)::int as windows from event_window_definitions
        group by definition_hash order by 1
    `);
    expect(rows).toEqual([{ windows: 1 }, { windows: 2 }]);

    // Rank prizes by the old rewards, which never expire.
    now = new Date(now.getTime() + 2 * MS_PER_HOUR);
    const pruned = await patched.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: MAINTENANCE,
    });
    expect(pruned.statusCode).toBe(200);
    const prizes = await db.execute<{ window: string; reward: unknown; expires: boolean }>(`
        select source_id as "window", reward, expires_at is not null as "expires" from prizes
        where source_id in ('${oneOff}', '${scheduled}', '${next}') order by created_at
    `);
    expect(new Map(prizes.rows.map((prize) => [prize.window, prize]))).toEqual(
        new Map([
            [
                oneOff,
                { window: oneOff, reward: { resources: { food: 3 }, items: {} }, expires: false },
            ],
            [
                scheduled,
                {
                    window: scheduled,
                    reward: { resources: { food: 3 }, items: {} },
                    expires: false,
                },
            ],
            [next, { window: next, reward: { resources: { food: 4 }, items: {} }, expires: true }],
        ])
    );
});

it("runs a window that has no snapshot by the pack, until it scores", async () => {
    const { databaseUrl, db } = await database();
    const first = await boot(databaseUrl, before);
    const player = await found(first, db);
    const windowId = await openWindow(first);
    await useToken(first, player);
    await first.close();
    // As a window that ran before snapshots.
    await db.execute(`delete from event_window_definitions where window_id = '${windowId}'`);

    const patched = await boot(databaseUrl, after);
    expect((await eventsOf(patched, player)).get(windowId)).toMatchObject({
        points: 1,
        tiers: [{ points: 5, reward: after.tiers[0].reward, reached: false }],
    });
    await useToken(patched, player);
    expect((await eventsOf(patched, player)).get(windowId)).toMatchObject({ points: 11 });
    const { rows } = await db.execute(`
        select definition from event_window_definitions
        join event_definitions on hash = definition_hash where window_id = '${windowId}'
    `);
    expect(rows).toEqual([
        {
            definition: expect.objectContaining({
                rules: [expect.objectContaining({ points: 10 })],
            }),
        },
    ]);
});

it("scores a window's first point by the snapshot another server took at the same moment", async () => {
    const { databaseUrl, db } = await database();
    const patched = await boot(databaseUrl, after);
    const player = await found(patched, db);
    const windowId = await openWindow(patched);

    // A server with the old pack takes the window's snapshot and hasn't committed yet.
    let request: Promise<void> | undefined;
    await new PgUnitOfWork(db).run(async ({ events }) => {
        await events.takeSnapshot(windowId, beforeDefinition);
        request = useToken(patched, player);
        await expectSessions(
            db,
            "wait_event_type = 'Lock' and query like '%event_window_definitions%'",
            1
        );
    });
    await request;

    expect((await eventsOf(patched, player)).get(windowId)).toMatchObject({
        points: 1,
        tiers: [{ points: 2, reward: before.tiers[0].reward, reached: false }],
    });
});

it("takes the snapshot of a window that nothing scored in when it freezes", async () => {
    const { databaseUrl, db } = await database();
    const app = await boot(databaseUrl, before);
    const windowId = await openWindow(app);

    now = new Date(now.getTime() + 2 * MS_PER_HOUR);
    expect(
        (await app.inject({ method: "POST", url: "/maintenance/prune", headers: MAINTENANCE }))
            .statusCode
    ).toBe(200);

    const { rows } = await db.execute(`
        select r.window_id, d.definition from event_results r
        join event_window_definitions w on w.window_id = r.window_id
        join event_definitions d on d.hash = w.definition_hash
    `);
    expect(rows).toEqual([{ window_id: windowId, definition: beforeDefinition }]);
});

it("stores a definition once, whatever the order of its keys", async () => {
    const { databaseUrl, db } = await database();
    await (await boot(databaseUrl, before)).close();
    const filtered = (where: Record<string, unknown>) =>
        EventDefinitionSchema.parse({ ...beforeFields, rules: [{ ...before.rules[0], where }] });
    const one = filtered({ itemId: "token", count: { min: 1 } });
    const other = filtered({ count: { min: 1 }, itemId: "token" });
    expect(Object.keys(other.rules[0].where)).not.toEqual(Object.keys(one.rules[0].where));

    await new PgUnitOfWork(db).run(async ({ events }) => {
        await events.takeSnapshot("first", one);
        await events.takeSnapshot("second", other);
    });
    const { rows } = await db.execute<{ definitions: number; windows: number }>(`
        select (select count(*)::int from event_definitions) as definitions,
            (select count(*)::int from event_window_definitions) as windows
    `);
    expect(rows).toEqual([{ definitions: 1, windows: 2 }]);

    // A window keeps the snapshot it has.
    await new PgUnitOfWork(db).run(async ({ events }) => {
        expect(await events.takeSnapshot("first", beforeDefinition)).toEqual(one);
    });
});
