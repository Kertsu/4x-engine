import { rm } from "node:fs/promises";

import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const now = new Date("2026-01-01T00:00:00Z");
const later = new Date("2026-01-01T01:00:00Z");

const fragment = { id: "fragment", effect: { type: "resources", amounts: { food: 1 } } };

const call = (commander: string) => ({
    id: `${commander}-call`,
    effect: { type: "unlock", commander },
});

/** One star allows level 2. Each after it costs 4 fragments and 50 food, for one level more. */
const growing = {
    levels: [{ xp: 0 }, { xp: 10 }, { xp: 30 }, { xp: 60 }],
    stars: [
        { maxLevel: 2 },
        { itemCost: { fragment: 4 }, cost: { food: 50 }, maxLevel: 3 },
        { itemCost: { fragment: 4 }, cost: { food: 50 }, maxLevel: 4 },
    ],
};

const packFiles = {
    resources: [{ id: "food", starting: 100, defaultStorage: 1000 }],
    buildings: [],
    items: [
        fragment,
        call("warden"),
        call("beetle"),
        { id: "egg", effect: { type: "drop", drop: "egg" } },
        { id: "book", effect: { type: "commanderXp", amount: 6 } },
    ],
    drops: [
        {
            id: "egg",
            entries: [{ id: "warden", weight: 1, reward: { items: { "warden-call": 1 } } }],
        },
    ],
    commanders: [
        {
            id: "warden",
            slots: ["leader"],
            synthesize: { itemCost: { fragment: 3 } },
            duplicateItems: { fragment: 2 },
            ...growing,
        },
        { id: "beetle", slots: ["companion"] },
        {
            id: "relic",
            slots: ["leader", "companion"],
            synthesize: { itemCost: { fragment: 1 } },
            ...growing,
            retired: true,
        },
    ],
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let contentPackDir: string;
let databaseUrl: string;
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
    contentPackDir = await createPack(packFiles);
}, 120_000);

afterAll(async () => {
    await postgres?.stop();
    await rm(contentPackDir, { recursive: true, force: true });
});

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

async function startApp(): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        clock: { now: () => now },
    });
    onTestFinished(() => app.close());

    return app;
}

type Holdings = {
    food?: number;
    items?: Record<string, number>;
    /** When each was unlocked, or also what it has gained since. */
    commanders?: Record<string, Date | Gained>;
};

type Gained = { xp?: number; stars?: number };

/** A player whose base holds these items and commanders. */
async function player(
    app: FastifyInstance,
    { food = 100, items = {}, commanders = {} }: Holdings = {}
) {
    const { headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    const id = String(founded.json().id);
    await new PgUnitOfWork(database).run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({
            ...base,
            resources: { ...base.resources, food },
            items,
            commanders: Object.entries(commanders).map(([commanderId, held]) => ({
                commanderId,
                unlockedAt: now,
                xp: 0,
                stars: 1,
                ...(held instanceof Date ? { unlockedAt: held } : held),
            })),
        });
    });

    return {
        id,
        headers,
        read: async () =>
            (await app.inject({ method: "GET", url: `/bases/${id}`, headers })).json(),
    };
}

type Player = Awaited<ReturnType<typeof player>>;

const post = (
    app: FastifyInstance,
    owner: Player,
    path: string,
    key = crypto.randomUUID(),
    payload: object = {}
) =>
    app.inject({
        method: "POST",
        url: `/bases/${owner.id}${path}`,
        headers: { ...owner.headers, "idempotency-key": key },
        payload,
    });

const use = (app: FastifyInstance, owner: Player, itemId: string) =>
    post(app, owner, `/items/${itemId}/use`);

const train = (app: FastifyInstance, owner: Player, commanderId: string, count: number) =>
    post(app, owner, "/items/book/use", undefined, { count, target: { commanderId } });

const addStar = (
    app: FastifyInstance,
    owner: Player,
    commanderId: string,
    star: number,
    key?: string
) => post(app, owner, `/commanders/${commanderId}/stars`, key, { star });

const synthesize = (app: FastifyInstance, owner: Player, commanderId: string, key?: string) =>
    post(app, owner, `/commanders/${commanderId}/synthesize`, key);

/** A commander as the base view shows it: a new one, but for what `changed` says. */
const view = (id: string, unlockedAt = now, changed: object = {}) => ({
    id,
    unlockedAt: unlockedAt.toISOString(),
    level: 1,
    maxLevel: id === "beetle" ? 1 : 2,
    xp: 0,
    stars: 1,
    ...changed,
});

describe("the commanders a base owns", () => {
    it("are listed in the pack's order, with the retired ones", async () => {
        const app = await startApp();
        const owner = await player(app, { commanders: { relic: now, beetle: now, warden: later } });

        expect(await owner.read()).toMatchObject({
            commanders: [view("warden", later), view("beetle"), view("relic")],
            retired: { commanders: ["relic"] },
        });
        expect((await (await player(app)).read()).commanders).toEqual([]);
    });

    it("show their level and its cap, also with more than the pack allows now", async () => {
        const app = await startApp();
        const owner = await player(app, {
            commanders: { warden: { xp: 10 }, beetle: { xp: 7, stars: 3 }, relic: { xp: 99 } },
        });

        expect((await owner.read()).commanders).toEqual([
            view("warden", now, { level: 2, xp: 10 }),
            view("beetle", now, { xp: 7, stars: 3 }),
            view("relic", now, { level: 2, xp: 99 }),
        ]);
    });

    it("are shown to nobody else", async () => {
        const app = await startApp();
        const owner = await player(app, { commanders: { warden: now } });
        const { headers } = await player(app);

        const base = await app.inject({ url: `/bases/${owner.id}`, headers });
        expect(base.statusCode).toBe(404);
        const profile = await app.inject({ url: `/bases/${owner.id}/profile`, headers });
        expect(profile.statusCode).toBe(200);
        expect(profile.body).not.toContain("warden");
    });
});

describe("unlocking a commander with an item", () => {
    it("takes the item from a drop table, then gives the commander, then its duplicate items", async () => {
        const app = await startApp();
        const owner = await player(app, { items: { egg: 2 } });

        for (const expected of [
            { items: { egg: 1, "warden-call": 0 }, commanders: [view("warden")] },
            { items: { egg: 0, "warden-call": 0, fragment: 2 }, commanders: [view("warden")] },
        ]) {
            const hatched = await use(app, owner, "egg");
            expect(hatched.json()).toMatchObject({ items: { "warden-call": 1 } });
            const used = await use(app, owner, "warden-call");
            expect(used.statusCode).toBe(200);
            expect(used.json()).toMatchObject(expected);
            expect(await owner.read()).toMatchObject(expected);
        }
    });

    it("spends nothing on one the base owns that has no duplicate items", async () => {
        const app = await startApp();
        const owner = await player(app, {
            items: { "beetle-call": 1 },
            commanders: { beetle: now },
        });

        const refused = await use(app, owner, "beetle-call");

        expect(refused.statusCode).toBe(409);
        expect(refused.json().error).toBe("ALREADY_UNLOCKED");
        expect(await owner.read()).toMatchObject({
            items: { "beetle-call": 1 },
            commanders: [view("beetle")],
        });
    });

    it("gives one and one duplicate when two items are used at once", async () => {
        const app = await startApp();
        const owner = await player(app, { items: { "warden-call": 2 } });

        const answers = await behindBaseLock(database, owner.id, () =>
            [1, 2].map(async () => use(app, owner, "warden-call"))
        );

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        expect(await owner.read()).toMatchObject({
            items: { "warden-call": 0, fragment: 2 },
            commanders: [view("warden")],
        });
    });
});

describe("training a commander with items", () => {
    it("gives it experience up to the cap, and spends every item used", async () => {
        const app = await startApp();
        const owner = await player(app, { items: { book: 9 }, commanders: { warden: now } });

        const trained = await train(app, owner, "warden", 1);
        expect(trained.json()).toMatchObject({
            items: { book: 8 },
            commanders: [view("warden", now, { xp: 6 })],
        });
        const capped = await train(app, owner, "warden", 3);
        const expected = {
            items: { book: 5 },
            commanders: [view("warden", now, { level: 2, xp: 10 })],
        };
        expect(capped.json()).toMatchObject(expected);
        expect(await owner.read()).toMatchObject(expected);
    });

    it.each([
        ["MAX_LEVEL_REACHED", 409, "relic"],
        ["INVALID_TARGET", 400, "beetle"],
    ])("is refused with %s, and spends nothing", async (error, status, commanderId) => {
        const app = await startApp();
        const owner = await player(app, { items: { book: 9 }, commanders: { relic: { xp: 10 } } });
        const before = await owner.read();

        const refused = await train(app, owner, commanderId, 2);

        expect({ status: refused.statusCode, error: refused.json().error }).toEqual({
            status,
            error,
        });
        expect(await owner.read()).toEqual(before);
    });
});

describe("paying for a star of a commander", () => {
    const trained = { xp: 10 };
    /** What the base has after one star, of 9 fragments and 100 food. */
    const paidOnce = {
        items: { fragment: 5 },
        resources: { food: { amount: 50 } },
        commanders: [view("warden", now, { level: 2, xp: 10, stars: 2, maxLevel: 3 })],
    };

    it("pays once for a double tap on two servers, though the base could pay for two", async () => {
        const servers = [await startApp(), await startApp()];
        const owner = await player(servers[0], {
            items: { fragment: 9 },
            commanders: { warden: trained },
        });

        const answers = await behindBaseLock(database, owner.id, () =>
            servers.map(async (app) => addStar(app, owner, "warden", 2))
        );

        const refused = answers.filter(({ statusCode }) => statusCode !== 200);
        expect(refused.map((answer) => answer.json().error)).toEqual(["NOT_NEXT_STAR"]);
        expect(refused[0].statusCode).toBe(409);
        expect(await owner.read()).toMatchObject(paidOnce);
    });

    it("answers a repeat with the base, and pays nothing more", async () => {
        const app = await startApp();
        const owner = await player(app, {
            items: { fragment: 9 },
            commanders: { warden: trained },
        });
        const key = crypto.randomUUID();

        const first = await addStar(app, owner, "warden", 2, key);
        const repeat = await addStar(app, owner, "warden", 2, key);

        expect(first.json()).toMatchObject(paidOnce);
        expect(repeat.headers["idempotent-replayed"]).toBe("true");
        expect(repeat.json()).toEqual(first.json());
    });

    it("lets a retired commander go on, with what it learns after", async () => {
        const app = await startApp();
        const owner = await player(app, {
            items: { fragment: 9, book: 9 },
            commanders: { relic: trained },
        });

        expect((await addStar(app, owner, "relic", 2)).statusCode).toBe(200);
        expect((await train(app, owner, "relic", 9)).json().commanders).toEqual([
            view("relic", now, { level: 3, xp: 30, stars: 2, maxLevel: 3 }),
        ]);
    });

    it.each([
        ["INSUFFICIENT_ITEMS", 409, "warden", 2, { items: { fragment: 3 } }],
        ["INSUFFICIENT_RESOURCES", 409, "warden", 2, { food: 49 }],
        ["MAX_STARS_REACHED", 409, "relic", 4, {}],
        ["NOT_NEXT_STAR", 409, "warden", 3, {}],
        ["COMMANDER_NOT_OWNED", 409, "beetle", 2, {}],
        ["UNKNOWN_COMMANDER", 400, "nobody", 2, {}],
        ["BAD_REQUEST", 400, "warden", 1.5, {}],
    ])("is refused with %s, and spends nothing", async (error, status, commanderId, star, has) => {
        const app = await startApp();
        const owner = await player(app, {
            items: { fragment: 9 },
            commanders: { warden: trained, relic: { stars: 3 } },
            ...has,
        });
        const before = await owner.read();

        const refused = await addStar(app, owner, commanderId, star);

        expect({ status: refused.statusCode, error: refused.json().error }).toEqual({
            status,
            error,
        });
        expect(await owner.read()).toEqual(before);
    });

    it("is for the owner of the base only", async () => {
        const app = await startApp();
        const owner = await player(app, {
            items: { fragment: 9 },
            commanders: { warden: trained },
        });
        const { headers } = await player(app);

        const refused = await addStar(app, { ...owner, headers }, "warden", 2);

        expect(refused.statusCode).toBe(404);
        expect((await owner.read()).items).toEqual({ fragment: 9 });
    });
});

describe("synthesizing a commander", () => {
    it("pays once for two requests at the same moment, on two servers", async () => {
        const servers = [await startApp(), await startApp()];
        const owner = await player(servers[0], { items: { fragment: 7 } });

        const answers = await behindBaseLock(database, owner.id, () =>
            servers.map(async (app) => synthesize(app, owner, "warden"))
        );

        const refused = answers.filter(({ statusCode }) => statusCode !== 200);
        expect(refused).toHaveLength(1);
        expect(refused[0].json().error).toBe("ALREADY_UNLOCKED");
        expect(await owner.read()).toMatchObject({
            items: { fragment: 4 },
            commanders: [view("warden")],
        });
    });

    it("answers a repeat with the base, and pays nothing more", async () => {
        const app = await startApp();
        const owner = await player(app, { items: { fragment: 7 } });
        const key = crypto.randomUUID();

        const first = await synthesize(app, owner, "warden", key);
        const repeat = await synthesize(app, owner, "warden", key);

        expect([first.statusCode, repeat.statusCode]).toEqual([200, 200]);
        expect(repeat.headers["idempotent-replayed"]).toBe("true");
        expect(repeat.json()).toEqual(first.json());
        expect(repeat.json().items).toEqual({ fragment: 4 });
    });

    it.each([
        ["INSUFFICIENT_ITEMS", 409, "warden", { items: { fragment: 2 } }],
        [
            "ALREADY_UNLOCKED",
            409,
            "warden",
            { items: { fragment: 7 }, commanders: { warden: now } },
        ],
        ["NOT_SYNTHESIZABLE", 409, "beetle", { items: { fragment: 7 } }],
        ["RETIRED", 409, "relic", { items: { fragment: 7 } }],
        ["UNKNOWN_COMMANDER", 400, "nobody", { items: { fragment: 7 } }],
    ])("is refused with %s, and spends nothing", async (error, status, commanderId, holdings) => {
        const app = await startApp();
        const owner = await player(app, holdings);
        const before = await owner.read();

        const refused = await synthesize(app, owner, commanderId);

        expect({ status: refused.statusCode, error: refused.json().error }).toEqual({
            status,
            error,
        });
        expect(await owner.read()).toEqual(before);
    });

    it("is for the owner of the base only", async () => {
        const app = await startApp();
        const owner = await player(app, { items: { fragment: 7 } });
        const { headers } = await player(app);

        const refused = await synthesize(app, { ...owner, headers }, "warden");

        expect(refused.statusCode).toBe(404);
        expect((await owner.read()).items).toEqual({ fragment: 7 });
    });
});
