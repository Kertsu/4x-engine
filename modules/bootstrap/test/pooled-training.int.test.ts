import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { addSeconds } from "@4x-engine/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const start = new Date("2026-01-01T00:00:00Z");
const BUILD_SECONDS = 60;
const TRAIN_CAPACITY = 5;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let pack: string;
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
    pack = await copyFixturePack();
    const update = async (file: string, change: (contents: never) => unknown) => {
        const path = join(pack, file);
        await writeFile(path, JSON.stringify(change(JSON.parse(await readFile(path, "utf8")))));
    };
    // A free barracks with two slots, slot 0 built, where unit-a trains for free.
    await update("buildings.json", (buildings: Array<object>) => [
        ...buildings,
        {
            id: "barracks",
            startingLevel: 1,
            levels: [{ buildSeconds: BUILD_SECONDS, trainCapacity: TRAIN_CAPACITY }],
            slots: [{}, {}],
        },
    ]);
    await update("units.json", (units: Array<{ id: string }>) =>
        units.map((unit) =>
            unit.id === "unit-a" ? { ...unit, trainedIn: "barracks", trainCost: {} } : unit
        )
    );
}, 120_000);

afterAll(async () => {
    await postgres?.stop();
    await rm(pack, { recursive: true, force: true });
});

beforeEach(async () => {
    now = start;
    databaseUrl = await postgres.createDatabase();
});

async function server(): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir: pack,
        authSecret: "test",
        clock: { now: () => now },
    });
    onTestFinished(() => app.close());

    return app;
}

it("checks a job against the slots built when the base's lock is taken, on two servers", async () => {
    const first = await server();
    const second = await server();
    const { headers } = await createAccount(first, "trainer");
    const baseId = (await first.inject({ method: "POST", url: "/bases", headers })).json().id;
    const send = (app: FastifyInstance, method: "GET" | "POST", path: string, payload?: object) =>
        app.inject({ method, url: `/bases/${baseId}${path}`, headers, payload });
    const train = (app: FastifyInstance) =>
        send(app, "POST", "/training", { unitId: "unit-a", count: 2 * TRAIN_CAPACITY });

    expect(
        (await send(first, "POST", "/builds", { buildingId: "barracks", slot: 1 })).statusCode
    ).toBe(201);
    now = addSeconds(start, BUILD_SECONDS - 1);
    expect((await train(first)).json()).toMatchObject({ error: "TRAINING_CAPACITY_EXCEEDED" });

    // Both requests wait for the base while slot 1 finishes; each checks the base it then finds.
    const database = connectForTest(databaseUrl);
    const answers = await behindBaseLock(
        database,
        baseId,
        () => [train(first), train(second)],
        () => {
            now = addSeconds(start, BUILD_SECONDS);
        }
    );

    expect(answers.map(({ statusCode }) => statusCode).toSorted((a, b) => a - b)).toEqual([
        201, 409,
    ]);
    expect(answers.map((answer) => answer.json().error)).toContain("TRAINING_BUSY");
    expect((await send(second, "GET", "")).json()).toMatchObject({
        buildings: { barracks: [1, 1] },
        trainingQueue: [{ unitId: "unit-a", count: 2 * TRAIN_CAPACITY }],
    });
});
