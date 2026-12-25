import { rm } from "node:fs/promises";

import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const now = new Date("2026-01-01T00:00:00Z");
const later = new Date("2026-01-01T01:00:00Z");

const fragment = { id: "fragment", effect: { type: "resources", amounts: { food: 1 } } };

const packFiles = {
    resources: [{ id: "food", starting: 100, defaultStorage: 1000 }],
    buildings: [],
    items: [fragment],
    commanders: [
        { id: "warden", slots: ["leader"] },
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
