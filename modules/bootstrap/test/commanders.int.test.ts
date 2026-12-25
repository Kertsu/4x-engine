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

const packFiles = {
    resources: [{ id: "food", starting: 100, defaultStorage: 1000 }],
    buildings: [],
    items: [
        fragment,
        call("warden"),
        call("beetle"),
        { id: "egg", effect: { type: "drop", drop: "egg" } },
    ],
    drops: [
        {
            id: "egg",
            entries: [{ id: "warden", weight: 1, reward: { items: { "warden-call": 1 } } }],
        },
    ],
    commanders: [
        { id: "warden", slots: ["leader"], duplicateItems: { fragment: 2 } },
        { id: "beetle", slots: ["companion"] },
        { id: "relic", slots: ["leader", "companion"], retired: true },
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

type Holdings = { items?: Record<string, number>; commanders?: Record<string, Date> };

/** A player whose base holds these items and commanders. */
async function player(app: FastifyInstance, { items = {}, commanders = {} }: Holdings = {}) {
    const { headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    const id = String(founded.json().id);
    await new PgUnitOfWork(database).run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({
            ...base,
            items,
            commanders: Object.entries(commanders).map(([commanderId, unlockedAt]) => ({
                commanderId,
                unlockedAt,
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

const post = (app: FastifyInstance, owner: Player, path: string, key = crypto.randomUUID()) =>
    app.inject({
        method: "POST",
        url: `/bases/${owner.id}${path}`,
        headers: { ...owner.headers, "idempotency-key": key },
        payload: {},
    });

const use = (app: FastifyInstance, owner: Player, itemId: string) =>
    post(app, owner, `/items/${itemId}/use`);

const view = (id: string, unlockedAt = now) => ({ id, unlockedAt: unlockedAt.toISOString() });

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
