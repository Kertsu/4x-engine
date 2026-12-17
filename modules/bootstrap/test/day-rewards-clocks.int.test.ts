import { rm } from "node:fs/promises";

import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

/** How far each server's clock is off: one ahead of the test's time, one behind it. */
const SKEW_MS = 10;
/** Each reward pays its own digit of food, so the amount tells how often each was paid. */
const PAID = { signIn: 1, vip: 10, daily: 100, weekly: 1000 };

const reach = [{ buildingId: "hall", level: 1 }];
const files = {
    resources: [{ id: "food", defaultStorage: 1_000_000 }],
    buildings: [{ id: "hall", startingLevel: 1, levels: [{ buildSeconds: 1 }] }],
    vip: { levels: [{ points: 0, dailyReward: { resources: { food: PAID.vip } } }] },
    signIn: { days: [{ reward: { resources: { food: PAID.signIn } } }] },
    quests: {
        quests: (["daily", "weekly"] as const).map((reset) => ({
            id: reset,
            reset,
            steps: [{ reach, reward: { resources: { food: PAID[reset] } } }],
        })),
    },
};

/** A Monday: a game day and a game week start at midnight UTC. */
const newDay = new Date("2026-01-05T00:00:00Z");
let now = new Date("2026-01-04T12:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let ahead: FastifyInstance;
let behind: FastifyInstance;

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    const directory = await createPack(files);
    try {
        const server = (skewMs: number) =>
            createApp({
                databaseUrl,
                authSecret: "test",
                clock: { now: () => new Date(now.getTime() + skewMs) },
                contentPackDir: directory,
            });
        ahead = await server(SKEW_MS);
        behind = await server(-SKEW_MS);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

afterAll(async () => {
    await ahead?.close();
    await behind?.close();
    await postgres?.stop();
});

/** A base founded the day before `newDay`, which has claimed nothing yet. */
async function foundPlayer() {
    now = new Date("2026-01-04T12:00:00Z");
    const { headers } = await createAccount(behind);
    const founded = await behind.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);
    const root = `/bases/${founded.json<{ id: string }>().id}`;
    const post = (on: FastifyInstance, url: string, payload?: object) =>
        on.inject({ method: "POST", url: `${root}${url}`, headers, ...(payload && { payload }) });

    return {
        /** Each claim on `on`, by its answer's status code or error. */
        claimAll: async (on: FastifyInstance) => {
            const outcome = async (url: string, payload?: object) => {
                const response = await post(on, url, payload);
                return response.statusCode === 200 ? 200 : response.json<{ error: string }>().error;
            };
            return {
                signIn: await outcome("/sign-in"),
                vip: await outcome("/vip/daily"),
                daily: await outcome("/quests/daily/claim", { step: 0 }),
                weekly: await outcome("/quests/weekly/claim", { step: 0 }),
            };
        },
        food: async (on: FastifyInstance) => {
            // Reading the quests settles the base and saves what a reset delivered.
            expect((await on.inject({ url: `${root}/quests`, headers })).statusCode).toBe(200);
            const base = await on.inject({ url: root, headers });
            return base.json<{ resources: { food: { amount: number } } }>().resources.food.amount;
        },
        status: async (on: FastifyInstance) => ({
            signIn: (await on.inject({ url: `${root}/sign-in`, headers })).json(),
            vip: (await on.inject({ url: `${root}/vip`, headers })).json<{
                dailyClaimed: boolean;
            }>().dailyClaimed,
            quests: (await on.inject({ url: `${root}/quests`, headers }))
                .json<{ quests: Array<{ periodStart: string; steps: Array<object> }> }>()
                .quests.map(({ periodStart, steps }) => ({ periodStart, ...steps[0] })),
        }),
    };
}

const allPaid = { signIn: 200, vip: 200, daily: 200, weekly: 200 };
const nonePaid = {
    signIn: "ALREADY_SIGNED_IN",
    vip: "ALREADY_CLAIMED",
    daily: "ALREADY_CLAIMED",
    weekly: "ALREADY_CLAIMED",
};

it("pays once per period when the server ahead goes first", async () => {
    const player = await foundPlayer();
    now = newDay;

    // The server ahead delivers both quests of the period that ended, then pays the new one.
    expect(await player.food(ahead)).toBe(PAID.daily + PAID.weekly);
    expect(await player.claimAll(ahead)).toEqual(allPaid);
    const paid = 2 * (PAID.daily + PAID.weekly) + PAID.signIn + PAID.vip;
    expect(await player.food(ahead)).toBe(paid);

    // The server behind reads and claims as the new period, which is claimed.
    expect(await player.status(behind)).toMatchObject({
        signIn: { streak: 1, claimedToday: true },
        vip: true,
        quests: [
            { periodStart: newDay.toISOString(), reached: true, claimed: true },
            { periodStart: newDay.toISOString(), reached: true, claimed: true },
        ],
    });
    expect(await player.claimAll(behind)).toEqual(nonePaid);
    expect(await player.food(behind)).toBe(paid);

    // The next day works as usual, with the streak one longer; the week isn't over yet.
    now = new Date("2026-01-06T12:00:00Z");
    expect(await player.claimAll(behind)).toEqual({ ...allPaid, weekly: "ALREADY_CLAIMED" });
    expect(await player.status(behind)).toMatchObject({ signIn: { streak: 2 } });
    expect(await player.food(ahead)).toBe(paid + PAID.signIn + PAID.vip + PAID.daily);
});

it("pays once per period when the server behind goes first", async () => {
    const player = await foundPlayer();
    now = newDay;

    // The server behind pays the period that ends, the one ahead the period that starts.
    expect(await player.claimAll(behind)).toEqual(allPaid);
    expect(await player.claimAll(ahead)).toEqual(allPaid);
    expect(await player.claimAll(behind)).toEqual(nonePaid);
    expect(await player.claimAll(ahead)).toEqual(nonePaid);

    const paid = 2 * (PAID.signIn + PAID.vip + PAID.daily + PAID.weekly);
    expect(await player.food(behind)).toBe(paid);
    expect(await player.food(ahead)).toBe(paid);
    expect(await player.status(behind)).toMatchObject({ signIn: { streak: 2 } });
});
