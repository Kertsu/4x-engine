import { rm } from "node:fs/promises";

import type { Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const deal = (id: string, extra: Record<string, unknown>) => ({
    id,
    currency: "food",
    price: 1,
    reward: { resources: { food: 1 } },
    ...extra,
});
const files = {
    resources: [
        { id: "food", defaultStorage: 1000, starting: 500 },
        { id: "gems", premium: true, starting: 100 },
    ],
    buildings: [],
    // A game day starts at 04:00 UTC, and a week on Sunday.
    time: { dayStartsAtHourUtc: 4, weekStartsOn: "sunday" },
    vip: { levels: [{ points: 0 }, { points: 1000 }], pointsPerPremiumSpent: { gems: 1 } },
    store: [
        deal("gem-deal", { currency: "gems", price: 5, limit: 2, limitResets: "daily" }),
        deal("last-one", { limit: 1, limitResets: "daily" }),
        deal("forever", { limit: 1 }),
    ],
    quests: {
        quests: [
            {
                id: "shopper",
                reset: "none",
                steps: [
                    {
                        count: { on: "purchase.made", where: { currency: "gems" }, points: 1 },
                        target: 100,
                        reward: { resources: { food: 1 } },
                    },
                ],
            },
        ],
    },
};

/** The engine's time for every server, give or take a server's own offset. */
let now = new Date("2026-03-30T12:00:00Z");
/** How far the clocks of `ahead` and `behind` are off. */
const SKEW_MS = 5;
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let api: FastifyInstance;
let ahead: FastifyInstance;
let behind: FastifyInstance;

/** Boots a server on `databaseUrl`, whose clock is `offset` ms off. The caller closes it. */
async function boot(
    url: string,
    packFiles: Record<string, unknown> = files,
    offset = 0,
    config: Partial<AppConfig> = {}
) {
    const directory = await createPack(packFiles);
    try {
        return await createApp({
            databaseUrl: url,
            authSecret: "test",
            clock: { now: () => new Date(now.getTime() + offset) },
            contentPackDir: directory,
            ...config,
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

beforeAll(async () => {
    postgres = await startPostgres();
    databaseUrl = await postgres.createDatabase();
    api = await boot(databaseUrl);
    ahead = await boot(databaseUrl, files, SKEW_MS);
    behind = await boot(databaseUrl, files, -SKEW_MS);
}, 120_000);

afterAll(async () => {
    await Promise.all([api, ahead, behind].map((app) => app?.close()));
    await postgres?.stop();
});

/** A new player's new base on `app`. */
async function found(app = api) {
    const { headers } = await createAccount(app);
    const response = await app.inject({ method: "POST", url: "/bases", headers });
    expect(response.statusCode).toBe(201);

    return { id: response.json<{ id: string }>().id, headers };
}

type Base = Awaited<ReturnType<typeof found>>;

const purchase = ({ id, headers }: Base, offerId: string, app = api, key?: string) =>
    app.inject({
        method: "POST",
        url: `/bases/${id}/store/${offerId}/purchase`,
        headers: key ? { ...headers, "idempotency-key": key } : headers,
    });

async function offerOf({ id, headers }: Base, offerId: string, app = api) {
    const response = await app.inject({ url: `/bases/${id}/store`, headers });
    expect(response.statusCode).toBe(200);

    return response
        .json<{ offers: Array<{ id: string }> }>()
        .offers.find((offer) => offer.id === offerId);
}

async function purchaseReports({ id, headers }: Base, app = api) {
    const response = await app.inject({ url: `/bases/${id}/reports`, headers });
    expect(response.statusCode).toBe(200);

    return response
        .json<{ reports: Array<{ id: string; type: string }> }>()
        .reports.filter(({ type }) => type === "store.purchased")
        .map((report) => report.id)
        .toSorted();
}

async function savedRow(baseId: string) {
    const { rows } = await database.execute<{ version: number; period_purchases: unknown }>(
        `select version, period_purchases from bases where id = '${baseId}'`
    );
    return rows[0];
}

const statusesOf = (responses: Array<{ statusCode: number }>) =>
    responses.map(({ statusCode }) => statusCode).toSorted((left, right) => left - right);

it("sells up to the limit each game day, and the store starts over at the exact reset", async () => {
    database = connectForTest(databaseUrl);
    now = new Date("2026-03-30T12:00:00Z");
    const base = await found();

    expect(await offerOf(base, "gem-deal")).toEqual({
        id: "gem-deal",
        currency: "gems",
        price: 5,
        reward: { resources: { food: 1 }, items: {} },
        limit: 2,
        limitResets: "daily",
        limitResetsAt: "2026-03-31T04:00:00.000Z",
        purchased: 0,
        remaining: 2,
        requires: null,
        locked: false,
        availableFrom: null,
        availableUntil: null,
        available: true,
    });
    expect(await offerOf(base, "forever")).toMatchObject({
        limitResets: null,
        limitResetsAt: null,
    });
    expect(
        statusesOf([await purchase(base, "gem-deal"), await purchase(base, "gem-deal")])
    ).toEqual([200, 200]);
    const refused = await purchase(base, "gem-deal");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe("PURCHASE_LIMIT_REACHED");

    now = new Date("2026-03-31T03:59:59.999Z");
    expect(await offerOf(base, "gem-deal")).toMatchObject({
        purchased: 2,
        remaining: 0,
        available: false,
        limitResetsAt: "2026-03-31T04:00:00.000Z",
    });
    expect((await purchase(base, "gem-deal")).statusCode).toBe(409);

    // Nothing runs at the reset, and reading the store writes nothing.
    now = new Date("2026-03-31T04:00:00.000Z");
    const before = await savedRow(base.id);
    expect(await offerOf(base, "gem-deal")).toMatchObject({
        purchased: 0,
        remaining: 2,
        available: true,
        limitResetsAt: "2026-04-01T04:00:00.000Z",
    });
    expect(await savedRow(base.id)).toEqual(before);

    const bought = await purchase(base, "gem-deal");
    expect(bought.statusCode).toBe(200);
    expect(bought.json()).toMatchObject({ resources: { gems: { amount: 85 } } });
    expect(await offerOf(base, "gem-deal")).toMatchObject({ purchased: 1, remaining: 1 });
    expect(await purchaseReports(base)).toEqual(
        [1, 2, 3].map((count) => `purchase:gem-deal:${count}`)
    );

    // VIP points and facts are as they were: one of each per purchase.
    const vip = await api.inject({ url: `/bases/${base.id}/vip`, headers: base.headers });
    expect(vip.json()).toMatchObject({ points: 15 });
    const quests = await api.inject({ url: `/bases/${base.id}/quests`, headers: base.headers });
    expect(quests.json().quests).toMatchObject([{ questId: "shopper", steps: [{ points: 3 }] }]);
});

it("counts a purchase that waits for the base's lock past the reset in the new day", async () => {
    database = connectForTest(databaseUrl);
    now = new Date("2026-04-02T03:59:00Z");
    const base = await found();
    expect((await purchase(base, "last-one")).statusCode).toBe(200);
    expect((await purchase(base, "last-one")).statusCode).toBe(409);

    const [waited] = await behindBaseLock(
        database,
        base.id,
        () => [purchase(base, "last-one")],
        () => {
            now = new Date("2026-04-02T04:00:00Z");
        }
    );

    expect(waited.statusCode).toBe(200);
    expect(await offerOf(base, "last-one")).toMatchObject({
        purchased: 1,
        remaining: 0,
        limitResetsAt: "2026-04-03T04:00:00.000Z",
    });
    expect((await savedRow(base.id)).period_purchases).toMatchObject({
        "last-one": { since: "2026-04-02T04:00:00.000Z", count: 1 },
    });
});

it("sells the last one once when two servers race for it", async () => {
    database = connectForTest(databaseUrl);
    now = new Date("2026-04-03T12:00:00Z");
    const base = await found();

    const responses = await behindBaseLock(database, base.id, () => [
        purchase(base, "last-one", api),
        purchase(base, "last-one", ahead),
    ]);

    expect(statusesOf(responses)).toEqual([200, 409]);
    expect(responses.find(({ statusCode }) => statusCode === 409)?.json().error).toBe(
        "PURCHASE_LIMIT_REACHED"
    );
    expect(await purchaseReports(base)).toEqual(["purchase:last-one:1"]);
});

it("doesn't sell a day's limit again on a server whose clock is behind", async () => {
    database = connectForTest(databaseUrl);
    now = new Date("2026-04-04T12:00:00Z");
    const base = await found();
    expect((await purchase(base, "gem-deal")).statusCode).toBe(200);

    // At the reset, a server a little ahead sells the new day's two.
    now = new Date("2026-04-05T04:00:00Z");
    for (let count = 0; count < 2; count += 1) {
        expect((await purchase(base, "gem-deal", ahead)).statusCode).toBe(200);
    }

    // One behind is still in the old day, where the base bought one of two.
    const refused = await purchase(base, "gem-deal", behind);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe("PURCHASE_LIMIT_REACHED");
    expect(await offerOf(base, "gem-deal", behind)).toMatchObject({
        purchased: 2,
        remaining: 0,
        limitResetsAt: "2026-04-06T04:00:00.000Z",
    });
    expect(await purchaseReports(base)).toEqual(
        [1, 2, 3].map((count) => `purchase:gem-deal:${count}`)
    );
});

it("answers a repeated action key from after the reset without buying again", async () => {
    database = connectForTest(databaseUrl);
    now = new Date("2026-04-07T03:59:59.999Z");
    const base = await found();
    const key = crypto.randomUUID();
    const first = await purchase(base, "gem-deal", api, key);
    expect(first.statusCode).toBe(200);

    now = new Date("2026-04-07T04:00:00Z");
    const repeat = await purchase(base, "gem-deal", api, key);

    expect(repeat.statusCode).toBe(200);
    expect(repeat.json()).toMatchObject({ resources: { gems: { amount: 95 } } });
    expect(await offerOf(base, "gem-deal")).toMatchObject({ purchased: 0, remaining: 2 });
    expect(await purchaseReports(base)).toEqual(["purchase:gem-deal:1"]);
});

it("keeps every purchase's report through pack updates that change limitResets", async () => {
    const url = await postgres.createDatabase();
    const offer = (extra: Record<string, unknown>) =>
        deal("deal", { limit: 2, limitResets: "daily", ...extra });
    /** Boots the pack, runs `use` on it, and stops it again. */
    const withPack = async (
        store: Array<unknown>,
        use: (app: FastifyInstance) => Promise<void>
    ) => {
        const app = await boot(url, { ...files, store }, 0, { allowPackIdRemoval: true });
        onTestFinished(() => app.close());
        await use(app);
        await app.close();
    };
    let base: Base | undefined;

    // Tuesday: two of the day's two.
    now = new Date("2026-03-31T05:00:00Z");
    await withPack([offer({})], async (app) => {
        base = await found(app);
        expect(
            statusesOf([await purchase(base, "deal", app), await purchase(base, "deal", app)])
        ).toEqual([200, 200]);
    });
    // Weekly from now on: both are this week's, so one more makes three of three.
    await withPack([offer({ limit: 3, limitResets: "weekly" })], async (app) => {
        expect(await offerOf(base!, "deal", app)).toMatchObject({ purchased: 2, remaining: 1 });
        expect((await purchase(base!, "deal", app)).statusCode).toBe(200);
        expect((await purchase(base!, "deal", app)).statusCode).toBe(409);
    });
    // Gone for a while.
    await withPack([deal("other", {})], async (app) => {
        expect((await purchase(base!, "deal", app)).statusCode).toBe(400);
    });
    // Back as daily, on the next day.
    now = new Date("2026-04-01T04:00:00Z");
    await withPack([offer({})], async (app) => {
        expect(await offerOf(base!, "deal", app)).toMatchObject({ purchased: 0, remaining: 2 });
        expect((await purchase(base!, "deal", app)).statusCode).toBe(200);
        expect(await purchaseReports(base!, app)).toEqual(
            [1, 2, 3, 4].map((count) => `purchase:deal:${count}`)
        );
    });
});
