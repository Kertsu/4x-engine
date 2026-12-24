import { rm } from "node:fs/promises";

import { DEFAULT_FREEZE_DELAY_MS } from "@4x-engine/application";
import { addMilliseconds, addSeconds, applyRetiredTimes, type ContentPack } from "@4x-engine/core";
import { PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { createAccount, homeWorldOf } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { eventFreezer } from "./event-freezer.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "operator" };
const coin = (count: number) => ({ items: { coin: count } });
const trained = (unitId: string) => ({
    on: "unit.trained",
    where: { unitId },
    points: { per: "count", points: 1 },
});

/** Every kind that can be retired has a live entry and one that `retire` retires. */
const packFiles = (retire: boolean) => {
    const retired = retire ? { retired: true } : {};
    return {
        resources: [{ id: "food", starting: 5000, defaultStorage: 100_000 }],
        buildings: [
            { id: "hall", startingLevel: 1, levels: [{ buildSeconds: 0 }, { buildSeconds: 60 }] },
            { id: "relic", levels: [{ buildSeconds: 60 }, { buildSeconds: 60 }], ...retired },
        ],
        units: [
            { id: "grunt", trainSeconds: 10, trainedIn: "hall" },
            { id: "veteran", trainSeconds: 10, trainedIn: "hall", ...retired },
        ],
        research: [
            {
                id: "lore",
                levels: [{ researchSeconds: 60, grants: { marches: 1 } }, { researchSeconds: 60 }],
                ...retired,
            },
        ],
        items: [
            { id: "token", effect: { type: "resources", amounts: { food: 1 } } },
            { id: "coin", effect: { type: "resources", amounts: { food: 1 } }, ...retired },
        ],
        roles: [{ id: "role" }, { id: "old-role", ...retired }],
        store: [
            { id: "deal", currency: "food", price: 1, reward: { items: { token: 1 } } },
            { id: "old-deal", currency: "food", price: 1, reward: coin(1), ...retired },
        ],
        products: [
            { id: "pack", reward: { items: { token: 1 } } },
            { id: "old-pack", reward: coin(2), ...retired },
        ],
        quests: {
            quests: [
                {
                    id: "old-quest",
                    reset: "none",
                    steps: [{ count: trained("veteran"), target: 2, reward: coin(1) }],
                    ...retired,
                },
                {
                    // Retired before its launch, which comes after the patch.
                    id: "launch-quest",
                    reset: "none",
                    availableFrom: at(600).toISOString(),
                    steps: [
                        {
                            reach: [{ buildingId: "hall", level: 1 }],
                            reward: { items: { token: 5 } },
                        },
                    ],
                    ...retired,
                },
            ],
        },
        events: [
            {
                id: "rush",
                durationSeconds: 3600,
                claimSeconds: 600,
                rules: [trained("grunt")],
                tiers: [{ points: 1, reward: coin(1) }],
                rankRewards: { personal: [{ from: 1, to: 1, reward: coin(3) }] },
                ...retired,
            },
        ],
    };
};

/**
 * Two minutes before the database's clock, which dates the patch: the first window of the event
 * starts a minute before the patch goes live, and the next one an hour later.
 */
const start = new Date(Math.floor(Date.now() / 1000) * 1000 - 120_000);
let now = start;
const at = (seconds: number) => addSeconds(start, seconds);
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
const directories: Array<string> = [];
const apps: Array<FastifyInstance> = [];

beforeAll(async () => {
    postgres = await startPostgres();
    databaseUrl = await postgres.createDatabase();
}, 120_000);

afterAll(async () => {
    for (const app of apps) {
        await app.close();
    }
    for (const directory of directories) {
        await rm(directory, { recursive: true, force: true });
    }
    await postgres?.stop();
});

async function boot(retire: boolean) {
    const directory = await createPack(packFiles(retire));
    directories.push(directory);
    const app = await createApp(
        {
            databaseUrl,
            authSecret: "test",
            adminToken: "admin",
            receiptsFake: true,
            contentPackDir: directory,
            clock: { now: () => now },
        },
        new FakeReceiptProvider()
    );
    apps.push(app);

    return { app, pack: loadContentPack(directory) };
}

/** The pack as the active server runs it: with the times its activation saved. */
async function withActiveTimes(pack: ContentPack): Promise<ContentPack> {
    const { rows } = await connectForTest(databaseUrl).execute<{
        retired_at: Record<string, string>;
    }>("select retired_at from pack_versions where active");
    const times = Object.entries(rows[0].retired_at).map(([key, time]) => [key, new Date(time)]);
    applyRetiredTimes(pack, Object.fromEntries(times));

    return pack;
}

type Player = { root: string; headers: Record<string, string> };

async function found(app: FastifyInstance): Promise<Player> {
    const { headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);

    return { root: `/bases/${founded.json().id}`, headers };
}

async function send(
    app: FastifyInstance,
    { root, headers }: Player,
    path: string,
    payload?: object
) {
    return app.inject({
        method: payload ? "POST" : "GET",
        url: `${root}${path}`,
        headers,
        ...(payload && { payload }),
    });
}

const expectCode = async (
    answer: Promise<{ statusCode: number; json: () => unknown }>,
    code: string
) => {
    const { statusCode, json } = await answer;
    expect({ statusCode, body: json() }).toMatchObject({ statusCode: 409, body: { error: code } });
};

const ids = (entries: Array<{ id: string }>) => entries.map(({ id }) => id);

it("starts nothing new of retired entries, and keeps what bases own, run and earned", async () => {
    // Before the patch: a base starts one of each, and scores in an hourly event's first window.
    const old = (await boot(false)).app;
    const schedule = await old.inject({
        method: "POST",
        url: "/admin/event-schedules",
        headers: ADMIN,
        payload: {
            templateId: "rush",
            anchorAt: at(60).toISOString(),
            periodSeconds: 3600,
            slots: [{ offsetSeconds: 0 }],
        },
    });
    expect(schedule.statusCode).toBe(201);
    const player = await found(old);
    for (const [path, payload] of [
        ["/builds", { buildingId: "relic" }],
        ["/research", { researchId: "lore" }],
        ["/training", { unitId: "veteran", count: 2 }],
        ["/role", { roleId: "old-role" }],
    ] as const) {
        expect((await send(old, player, path, payload)).statusCode).toBeLessThan(300);
    }
    now = at(120);
    expect((await send(old, player, "/training", { unitId: "grunt", count: 3 })).statusCode).toBe(
        201
    );
    // The base scores 3 in the first window at 150 s, read but not saved before the patch.
    now = at(200);
    expect((await send(old, player, "")).statusCode).toBe(200);
    const progress = await connectForTest(databaseUrl).execute("select * from event_progress");
    expect(progress.rows).toEqual([]);

    // The patch retires them.
    const { app, pack } = await boot(true);
    now = at(300);

    const base = (await send(app, player, "")).json();
    expect(base).toMatchObject({
        buildings: { relic: [1] },
        research: { lore: 1 },
        units: { veteran: 2, grunt: 3 },
        role: "old-role",
        marchLimit: 2,
        retired: {
            buildings: ["relic"],
            units: ["veteran"],
            research: ["lore"],
            roles: ["old-role"],
        },
    });
    await expectCode(send(app, player, "/builds", { buildingId: "relic" }), "RETIRED");
    await expectCode(send(app, player, "/research", { researchId: "lore" }), "RETIRED");
    await expectCode(send(app, player, "/training", { unitId: "veteran", count: 1 }), "RETIRED");
    await expectCode(send(app, await found(app), "/role", { roleId: "old-role" }), "RETIRED");
    await expectCode(
        app.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: ADMIN,
            payload: { templateId: "rush", startsAt: at(4000).toISOString() },
        }),
        "RETIRED"
    );

    // The store and the catalog leave them out; a receipt still grants.
    expect(ids((await send(app, player, "/store")).json().offers)).toEqual(["deal"]);
    await expectCode(send(app, player, "/store/old-deal/purchase", {}), "OFFER_UNAVAILABLE");
    expect(ids((await send(app, player, "/products")).json().products)).toEqual(["pack"]);
    await expectCode(send(app, player, "/products/old-pack/reserve", {}), "OFFER_UNAVAILABLE");
    const receipt = await send(app, player, "/receipts", {
        provider: "fake",
        receipt: { transactionId: "t1", productId: "old-pack" },
    });
    expect(receipt.json()).toMatchObject({ productId: "old-pack", items: coin(2).items });

    // The quest reached before the patch is listed until its step is claimed.
    expect((await send(app, player, "/quests")).json().quests).toMatchObject([
        { questId: "old-quest", retired: true, steps: [{ reached: true, claimed: false }] },
    ]);
    const claimed = await send(app, player, "/quests/old-quest/claim", { step: 0 });
    expect(claimed.json()).toMatchObject({ items: coin(1).items });
    expect((await send(app, player, "/quests")).json().quests).toEqual([]);

    // The window it scored in runs on and takes more points; the next one never opens.
    expect((await send(app, player, "/training", { unitId: "grunt", count: 2 })).statusCode).toBe(
        201
    );
    now = at(3700);
    const events = (await app.inject({ url: "/events", headers: player.headers })).json().events;
    expect(events).toMatchObject([{ templateId: "rush", state: "ended", retired: true }]);
    expect(events).toHaveLength(1);
    expect((await send(app, player, "/events")).json().events).toMatchObject([
        { eventId: events[0].id, points: 5, retired: true, tiers: [{ reached: true }] },
    ]);

    // It freezes, ranks and pays its prize.
    now = addMilliseconds(at(3660), DEFAULT_FREEZE_DELAY_MS);
    const freezer = eventFreezer(
        await withActiveTimes(pack),
        { now: () => now },
        new PgUnitOfWork(connectForTest(databaseUrl))
    );
    expect(await freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });
    const prizes = (await send(app, player, "/prizes")).json().prizes;
    expect(prizes).toMatchObject([{ reward: coin(3), details: { rank: 1 } }]);
    const paid = await send(app, player, `/prizes/${prizes[0].id}/claim`, {});
    expect(paid.statusCode).toBe(200);
    expect((await send(app, player, "")).json().items).toMatchObject({ coin: 6 });

    // After its claim period its leaderboard is still there; the next window's never was.
    now = at(4300);
    const worldId = await homeWorldOf(app, player);
    const leaderboard = (eventId: string) =>
        app.inject({
            url: `/events/${eventId}/leaderboard?worldId=${worldId}`,
            headers: player.headers,
        });
    const first = await leaderboard(events[0].id);
    expect(first.json()).toMatchObject({ final: true, entries: [{ rank: 1, points: 5 }] });
    const next = await leaderboard(`${schedule.json().id}:${at(3660).toISOString()}`);
    expect({ status: next.statusCode, body: next.json() }).toMatchObject({
        status: 404,
        body: { error: "UNKNOWN_EVENT" },
    });

    // The quest retired before its launch pays nothing after it.
    expect((await send(app, player, "/quests")).json().quests).toEqual([]);
    await expectCode(
        send(app, player, "/quests/launch-quest/claim", { step: 0 }),
        "STEP_NOT_REACHED"
    );
});
