import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { addSeconds } from "@4x-engine/core";
import type { Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const start = new Date("2026-01-01T00:00:00Z");
const BUILD_SECONDS = 60;
const SECONDS_PER_HELP = 30;
/** Three slots; slot 1 needs the fixture's producer at level 2 first. */
const SLOTS = [{}, { requires: [{ buildingId: "alpha-producer", level: 2 }] }, {}];

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;
const packs: Array<string> = [];

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(async () => {
    await postgres?.stop();
    await Promise.all(packs.map((pack) => rm(pack, { recursive: true, force: true })));
});

beforeEach(async () => {
    now = start;
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** The fixture with a free two-level `barracks`, in `slots` when given, and room to build. */
async function packWith(slots?: Array<object>): Promise<string> {
    const directory = await copyFixturePack();
    packs.push(directory);
    const update = async (file: string, change: (contents: never) => unknown) => {
        const path = join(directory, file);
        await writeFile(path, JSON.stringify(change(JSON.parse(await readFile(path, "utf8")))));
    };
    await update("buildings.json", (buildings: Array<object>) => [
        ...buildings,
        {
            id: "barracks",
            levels: [{ buildSeconds: BUILD_SECONDS }, { buildSeconds: BUILD_SECONDS }],
            ...(slots && { slots }),
        },
    ]);
    await update("base.json", (base: { grants?: object }) => ({
        ...base,
        allianceCooldownSeconds: undefined,
        allianceBuildHelp: { secondsPerHelp: SECONDS_PER_HELP, maxHelpers: 2 },
        grants: { ...base.grants, buildQueues: 3 },
    }));

    return directory;
}

async function server(contentPackDir: string): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        clock: { now: () => now },
    });
    onTestFinished(() => app.close());

    return app;
}

/** A new player with a base on `app`, or the player `existing` as `app` serves them. */
async function player(app: FastifyInstance, existing?: { id: string; headers: object }) {
    const headers =
        existing?.headers ?? (await createAccount(app, `player-${crypto.randomUUID()}`)).headers;
    const id =
        existing?.id ?? (await app.inject({ method: "POST", url: "/bases", headers })).json().id;
    const send = (method: "GET" | "POST", path: string, payload?: object) =>
        app.inject({ method, url: `/bases/${id}${path}`, headers, payload });

    return {
        id: String(id),
        headers,
        base: async () => (await send("GET", "")).json(),
        build: (payload: object) => send("POST", "/builds", payload),
        alliance: (path: string, payload?: object) => send("POST", `/alliance${path}`, payload),
        helpRequests: async () => (await send("GET", "/alliance/build-help")).json(),
    };
}

const later = (seconds: number) => {
    now = addSeconds(now, seconds);
};

async function storedBarracks(baseId: string) {
    const { rows } = await database.execute<{ buildings: Record<string, Array<number>> }>(
        `select buildings from bases where id = '${baseId}'`
    );
    return rows[0].buildings.barracks;
}

describe("building slots over HTTP", () => {
    it("asks for a slot only where there are several, and one the pack has", async () => {
        const owner = await player(await server(await packWith(SLOTS)));

        expect((await owner.build({ buildingId: "barracks" })).json()).toMatchObject({
            error: "SLOT_REQUIRED",
        });
        expect((await owner.build({ buildingId: "barracks", slot: 3 })).json()).toMatchObject({
            error: "UNKNOWN_SLOT",
        });
        for (const slot of ["1", -1, 1.5, 1e20, null]) {
            const refused = await owner.build({ buildingId: "barracks", slot });
            expect(refused.statusCode).toBe(400);
            expect(refused.json().error).toBe("BAD_REQUEST");
        }
        expect((await owner.build({ buildingId: "storehouse", slot: 1 })).json()).toMatchObject({
            error: "UNKNOWN_SLOT",
        });
        expect((await owner.build({ buildingId: "storehouse", slot: 0 })).statusCode).toBe(201);
        expect((await owner.build({ buildingId: "processor" })).statusCode).toBe(201);
        expect((await owner.base()).buildQueue).toMatchObject([
            { buildingId: "storehouse", slot: 0, targetLevel: 1 },
            { buildingId: "processor", slot: 0, targetLevel: 1 },
        ]);
        // With the queue full, a slot that doesn't exist still comes first.
        expect((await owner.build({ buildingId: "barracks", slot: 0 })).statusCode).toBe(201);
        expect((await owner.build({ buildingId: "barracks", slot: 9 })).json()).toMatchObject({
            error: "UNKNOWN_SLOT",
        });
        expect((await owner.build({ buildingId: "barracks", slot: 2 })).json()).toMatchObject({
            error: "QUEUE_BUSY",
        });
    });

    it("unlocks a slot, builds slots out of order and at once, and saves each", async () => {
        const owner = await player(await server(await packWith(SLOTS)));

        expect(await owner.base()).toMatchObject({
            buildings: { barracks: [0, 0, 0], storehouse: [0], "alpha-producer": [1] },
            slotsUnlocked: { barracks: [true, false, true], storehouse: [true] },
        });
        expect((await owner.build({ buildingId: "barracks", slot: 1 })).json()).toMatchObject({
            error: "PREREQUISITE_NOT_MET",
        });

        expect((await owner.build({ buildingId: "barracks", slot: 2 })).statusCode).toBe(201);
        expect((await owner.build({ buildingId: "barracks", slot: 2 })).json()).toMatchObject({
            error: "ALREADY_QUEUED",
        });
        expect((await owner.build({ buildingId: "alpha-producer" })).statusCode).toBe(201);
        later(BUILD_SECONDS);
        expect(await owner.base()).toMatchObject({
            buildings: { barracks: [0, 0, 1], "alpha-producer": [2] },
            slotsUnlocked: { barracks: [true, true, true] },
        });

        expect((await owner.build({ buildingId: "barracks", slot: 1 })).statusCode).toBe(201);
        expect((await owner.build({ buildingId: "barracks", slot: 2 })).statusCode).toBe(201);
        expect((await owner.base()).buildQueue).toMatchObject([
            { slot: 1, targetLevel: 1 },
            { slot: 2, targetLevel: 2 },
        ]);
        later(BUILD_SECONDS);
        expect((await owner.base()).buildings.barracks).toEqual([0, 1, 2]);
        // A read settles without saving; the next action saves what it settled.
        expect((await owner.build({ buildingId: "barracks", slot: 0 })).statusCode).toBe(201);
        expect(await storedBarracks(owner.id)).toEqual([0, 1, 2]);
    });

    it("lets a base saved before its pack gained slots build the new ones", async () => {
        const single = await server(await packWith());
        const owner = await player(single);
        expect((await owner.build({ buildingId: "barracks" })).statusCode).toBe(201);
        later(BUILD_SECONDS);
        expect((await owner.build({ buildingId: "barracks" })).statusCode).toBe(201);
        later(BUILD_SECONDS);
        expect((await owner.build({ buildingId: "storehouse" })).statusCode).toBe(201);
        expect(await storedBarracks(owner.id)).toEqual([2]);

        const ownerNow = await player(await server(await packWith(SLOTS)), owner);
        expect(await ownerNow.base()).toMatchObject({
            buildings: { barracks: [2, 0, 0] },
            slotsUnlocked: { barracks: [true, false, true] },
        });
        expect((await ownerNow.build({ buildingId: "barracks" })).json()).toMatchObject({
            error: "SLOT_REQUIRED",
        });
        expect((await ownerNow.build({ buildingId: "barracks", slot: 2 })).statusCode).toBe(201);
        later(BUILD_SECONDS);
        expect((await ownerNow.build({ buildingId: "processor" })).statusCode).toBe(201);
        expect(await storedBarracks(owner.id)).toEqual([2, 0, 1]);
    });

    it("keeps slots to build jobs, from 0", async () => {
        const owner = await player(await server(await packWith(SLOTS)));
        expect((await owner.build({ buildingId: "barracks", slot: 2 })).statusCode).toBe(201);

        for (const change of ["set slot = -1", "set kind = 'research'"]) {
            await expect(database.execute(`update queue_jobs ${change}`)).rejects.toMatchObject({
                cause: { constraint: "queue_jobs_slot" },
            });
        }
    });
});
