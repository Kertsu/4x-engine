import { rm } from "node:fs/promises";

import { DEFAULT_FREEZE_DELAY_MS } from "@4x-engine/application";
import { addMilliseconds, addSeconds, applyRetiredTimes, type ContentPack } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { createAccount, homeWorldOf } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { eventFreezer } from "./event-freezer.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "operator" };

/** An event of one-minute windows that pays a tier and a rank prize; `retire` retires it. */
const packFiles = (retire: boolean) => ({
    resources: [{ id: "food", starting: 1000, defaultStorage: 100_000 }],
    buildings: [{ id: "hall", startingLevel: 1, levels: [{ buildSeconds: 0 }] }],
    units: [{ id: "grunt", trainSeconds: 10, trainedIn: "hall" }],
    events: [
        {
            id: "rush",
            durationSeconds: 60,
            claimSeconds: 60,
            rules: [{ on: "unit.trained", points: { per: "count", points: 1 } }],
            tiers: [{ points: 1, reward: { resources: { food: 10 } } }],
            rankRewards: { personal: [{ from: 1, to: 1, reward: { resources: { food: 50 } } }] },
            ...(retire && { retired: true }),
        },
    ],
});

/**
 * Near the database's clock, which dates the patch: the windows the tests make start half a minute
 * later, after the patch.
 */
let start: Date;
let now: Date;
const at = (seconds: number) => addSeconds(start, seconds);
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    start = new Date(Math.floor(Date.now() / 1000) * 1000);
    now = start;
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** A server with the pack, on the shared clock; stopped when the test ends. */
async function boot(retire: boolean) {
    const directory = await createPack(packFiles(retire));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const app = await createApp({
        databaseUrl,
        authSecret: "test",
        adminToken: "admin",
        contentPackDir: directory,
        clock: { now: () => now },
    });
    onTestFinished(() => app.close());

    return { app, pack: loadContentPack(directory) };
}

/** What freezes rankings on a server with `pack`, which has the times its activation saved. */
async function freezerOf(pack: ContentPack) {
    const { rows } = await database.execute<{ retired_at: Record<string, string> }>(
        "select retired_at from pack_versions where active"
    );
    const times = Object.entries(rows[0].retired_at).map(([key, time]) => [key, new Date(time)]);
    applyRetiredTimes(pack, Object.fromEntries(times));

    return eventFreezer(pack, { now: () => now }, new PgUnitOfWork(connectForTest(databaseUrl)));
}

async function count(table: string): Promise<number> {
    const { rows } = await database.execute<{ count: string }>(`select count(*) from ${table}`);
    return Number(rows[0].count);
}

type Player = { root: string; headers: Record<string, string> };

async function found(app: FastifyInstance): Promise<Player> {
    const { headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);

    return { root: `/bases/${founded.json().id}`, headers };
}

async function train(app: FastifyInstance, { root, headers }: Player, units: number) {
    const answer = await app.inject({
        method: "POST",
        url: `${root}/training`,
        headers,
        payload: { unitId: "grunt", count: units },
    });
    expect(answer.statusCode).toBe(201);
}

it("freezes, ranks and pays nothing for points an old server saved after the patch", async () => {
    const old = (await boot(false)).app;
    const windowIds: Array<string> = [];
    for (const startsAt of [at(30), addMilliseconds(at(30), 1)]) {
        const created = await old.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: ADMIN,
            payload: { templateId: "rush", startsAt: startsAt.toISOString() },
        });
        expect(created.statusCode).toBe(201);
        windowIds.push(created.json().id);
    }
    const player = await found(old);

    // The patch goes live. The old server hasn't noticed yet, and saves points in both windows.
    const patched = await boot(true);
    now = at(35);
    await train(old, player, 1);
    now = at(50);
    await train(old, player, 1);
    expect(await count("event_progress")).toBe(2);
    const definitions = await count("event_window_definitions");
    const food = async () =>
        (await patched.app.inject({ url: player.root, headers: player.headers })).json().resources
            .food.amount;
    const before = await food();

    // Long after both windows, and their claim periods, ended.
    const freezer = await freezerOf(patched.pack);
    now = addMilliseconds(at(30 + 60 + 60), DEFAULT_FREEZE_DELAY_MS + 1000);
    const nothing = { frozenWindows: 0, waitingWindows: 0, failedWindows: [] };
    expect(await freezer.freezeDue({ sweep: true })).toMatchObject(nothing);
    // A second pass finds nothing to wait for either.
    expect(await freezer.freezeDue({ sweep: true })).toMatchObject(nothing);

    expect(await count("event_results")).toBe(0);
    expect(await count("prizes")).toBe(0);
    expect(await count("event_window_definitions")).toBe(definitions);
    expect(await food()).toBe(before);
    const reports = await patched.app.inject({
        url: `${player.root}/reports`,
        headers: player.headers,
    });
    expect(JSON.stringify(reports.json())).not.toContain("event.rewarded");
    for (const id of windowIds) {
        const leaderboard = await patched.app.inject({
            url: `/events/${id}/leaderboard?worldId=${await homeWorldOf(patched.app, player)}`,
            headers: player.headers,
        });
        expect({ status: leaderboard.statusCode, body: leaderboard.json() }).toMatchObject({
            status: 404,
            body: { error: "UNKNOWN_EVENT" },
        });
        const claim = await patched.app.inject({
            method: "POST",
            url: `${player.root}/events/${id}/claim`,
            headers: player.headers,
            payload: { tier: 0 },
        });
        expect(claim.statusCode).toBe(404);
    }
});

it("adds no row for a retired template's schedule, period after period", async () => {
    const old = (await boot(false)).app;
    const schedule = await old.inject({
        method: "POST",
        url: "/admin/event-schedules",
        headers: ADMIN,
        payload: {
            templateId: "rush",
            anchorAt: at(30).toISOString(),
            periodSeconds: 60,
            slots: [{ offsetSeconds: 0 }],
        },
    });
    expect(schedule.statusCode).toBe(201);

    const patched = await boot(true);
    const player = await found(patched.app);
    const freezer = await freezerOf(patched.pack);
    for (let period = 0; period < 5; period++) {
        now = at(35 + period * 60);
        await train(patched.app, player, 1);
        now = addMilliseconds(at(30 + (period + 3) * 60), DEFAULT_FREEZE_DELAY_MS);
        expect(await freezer.freezeDue({ sweep: true })).toMatchObject({
            frozenWindows: 0,
            waitingWindows: 0,
            failedWindows: [],
        });
        const events = await patched.app.inject({ url: "/events", headers: player.headers });
        expect(events.json().events).toEqual([]);
        const own = await patched.app.inject({
            url: `${player.root}/events`,
            headers: player.headers,
        });
        expect(own.json().events).toEqual([]);
    }

    for (const table of ["event_results", "event_window_definitions", "event_progress", "prizes"]) {
        expect(await count(table)).toBe(0);
    }
});
