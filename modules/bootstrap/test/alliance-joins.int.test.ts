import { rm } from "node:fs/promises";

import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { allianceOf, foundPlayer, memberIds } from "./alliance-players.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let app: FastifyInstance;

beforeAll(async () => {
    postgres = await startPostgres();
    const directory = await createPack({
        resources: [{ id: "supply", starting: 20, defaultStorage: 100 }],
        buildings: [],
        base: { allianceSize: 3 },
    });
    try {
        app = await createApp({
            databaseUrl: await postgres.createDatabase(),
            contentPackDir: directory,
            authSecret: "test",
            clock: { now: () => now },
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

afterAll(async () => {
    await app?.close();
    await postgres?.stop();
});

const players = (count: number) =>
    Promise.all(Array.from({ length: count }, () => foundPlayer(app)));

describe("an approval", () => {
    it("tells every member, the new one included, and drops the request", async () => {
        const [leader, member, joining, outsider] = await players(4);
        const allianceId = await allianceOf(leader, member);
        await joining.post("/request", { allianceId });

        const approved = await leader.post("/approve", { baseId: joining.id });

        expect(approved.statusCode).toBe(200);
        for (const told of [leader, member, joining]) {
            expect(await told.reports("alliance.memberJoined")).toContainEqual({
                id: expect.any(String),
                type: "alliance.memberJoined",
                at: now.toISOString(),
                payload: { allianceId, baseId: joining.id, joinedBy: "request" },
                read: false,
            });
        }
        // The first to join was told of both joins; the one who came last only of its own.
        expect(await member.reports("alliance.memberJoined")).toHaveLength(2);
        expect(await joining.reports("alliance.memberJoined")).toHaveLength(1);
        expect(await outsider.reports("alliance.memberJoined")).toEqual([]);
        expect((await joining.get()).json().request).toBeNull();
    });

    it("into a full alliance tells nobody, and keeps the request", async () => {
        const [leader, second, third, late] = await players(4);
        const allianceId = await allianceOf(leader, second, third);
        await late.post("/request", { allianceId });

        const refused = await leader.post("/approve", { baseId: late.id });

        expect(refused.json().error).toBe("ALLIANCE_FULL");
        expect(await leader.reports("alliance.memberJoined")).toHaveLength(2);
        expect(await memberIds(app, allianceId, leader)).toEqual(
            [leader.id, second.id, third.id].toSorted()
        );
        expect((await late.get()).json().request).toMatchObject({ allianceId });
    });
});
