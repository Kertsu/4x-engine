import { rm } from "node:fs/promises";

import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const files = {
    resources: [{ id: "food", defaultStorage: 100 }],
    buildings: [],
    time: { dayStartsAtHourUtc: 4, weekStartsOn: "sunday" },
};
// Boot opens World 1 at this time; each test sets its own.
let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let app: FastifyInstance;

beforeAll(async () => {
    postgres = await startPostgres();
    const directory = await createPack(files);
    try {
        app = await createApp({
            databaseUrl: await postgres.createDatabase(),
            authSecret: "test",
            clock: { now: () => now },
            contentPackDir: directory,
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

afterAll(async () => {
    await app?.close();
    await postgres?.stop();
});

it("tells a signed-in player the engine's time and when the day, week and month end", async () => {
    // Sunday 1 March, but before 04:00 it's still Saturday and February.
    now = new Date("2026-03-01T03:59:59.999Z");
    const signUp = await app.inject({
        method: "POST",
        url: "/accounts",
        payload: { name: "tester" },
    });
    const headers = { authorization: `Bearer ${signUp.json().token}` };
    const getTime = async () => {
        const response = await app.inject({ url: "/time", headers });
        expect(response.statusCode).toBe(200);
        return response.json();
    };

    expect(await getTime()).toEqual({
        asOf: "2026-03-01T03:59:59.999Z",
        dayEndsAt: "2026-03-01T04:00:00.000Z",
        weekEndsAt: "2026-03-01T04:00:00.000Z",
        monthEndsAt: "2026-03-01T04:00:00.000Z",
    });

    now = new Date("2026-03-01T04:00:00Z");
    expect(await getTime()).toEqual({
        asOf: "2026-03-01T04:00:00.000Z",
        dayEndsAt: "2026-03-02T04:00:00.000Z",
        weekEndsAt: "2026-03-08T04:00:00.000Z",
        monthEndsAt: "2026-04-01T04:00:00.000Z",
    });
});

it("requires a sign-in", async () => {
    const response = await app.inject({ url: "/time" });
    expect(response.statusCode).toBe(401);
});
