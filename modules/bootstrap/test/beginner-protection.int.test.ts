import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { BaseView } from "@4x-engine/application";
import type { Base } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import { copyFixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DAY_MS = 86_400_000;
const untilBuilding = { buildingId: "storehouse", level: 1 };
const army = { "unit-a": 1 };
let timestamp = Date.parse("2026-01-01T00:00:00Z");
const clock = { now: () => new Date(timestamp) };

let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;
let app: FastifyInstance;

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    const directory = await copyFixturePack();
    try {
        const path = join(directory, "base.json");
        const settings = JSON.parse(await readFile(path, "utf8"));
        const protecting = {
            ...settings,
            grants: { marches: 2, scouts: 1 },
            scoutSpeed: 3600,
            rallyWaitSeconds: [3600],
            beginnerProtection: { seconds: DAY_MS / 1000, untilBuilding },
        };
        await writeFile(path, JSON.stringify(protecting));
        app = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            clock,
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
    database = connect(databaseUrl);
    transactions = new PgUnitOfWork(database.db);
}, 120_000);

afterAll(async () => {
    await database?.close();
    await app?.close();
    await postgres?.stop();
});

/** Saves `changes` to the player's base. */
const change = ({ id }: Player, changes: Partial<Base>) =>
    transactions.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({ ...base, ...changes });
    });

/** A player with an army, whose base was founded now. */
async function beginner(): Promise<Player> {
    const player = await foundPlayer(app);
    await change(player, { units: { "unit-a": 5 } });
    return player;
}

/** A player whose base is from before foundings were recorded. */
async function veteran(): Promise<Player> {
    const player = await beginner();
    await change(player, { foundedAt: null });
    return player;
}

const post = ({ id, headers }: Player, path: string, payload: object) =>
    app.inject({ method: "POST", url: `/bases/${id}${path}`, headers, payload });
const read = async ({ id, headers }: Player) =>
    (await app.inject({ url: `/bases/${id}`, headers })).json<BaseView>();
const protectionOf = async (player: Player) => (await read(player)).beginnerProtection;
const attack = (from: Player, to: Player) => post(from, "/marches", { baseId: to.id, army });

async function rallyOn(target: Player, leader: Player): Promise<string> {
    const started = await post(leader, "/rallies", {
        baseId: target.id,
        waitSeconds: 3600,
        army,
    });
    expect(started.statusCode, started.body).toBe(201);
    return started.json<BaseView>().marches[0].rallyId!;
}

it("protects a base from its founding on, and shows its owner until when", async () => {
    const player = await foundPlayer(app);
    const saved = await transactions.run(({ bases }) => bases.findById(player.id));
    expect(saved).toMatchObject({
        foundedAt: clock.now(),
        resourcesAt: clock.now(),
        beginnerProtectionForfeitedAt: null,
    });

    const endsAt = new Date(timestamp + DAY_MS).toISOString();
    const protection = { active: true, endsAt, untilBuilding, forfeitedAt: null };
    expect(await protectionOf(player)).toEqual(protection);

    const attacker = await veteran();
    const refusals = [
        await attack(attacker, player),
        await post(attacker, "/scouts", { baseId: player.id }),
    ];
    for (const refused of refusals) {
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject({ error: "TARGET_SHIELDED" });
    }

    timestamp += DAY_MS;
    expect(await protectionOf(player)).toEqual({ ...protection, active: false });
    expect((await attack(attacker, player)).statusCode).toBe(201);
});

it("never protects a base from before foundings were recorded", async () => {
    const player = await veteran();
    expect(await protectionOf(player)).toBeNull();
    expect((await attack(await veteran(), player)).statusCode).toBe(201);
});

it("ends for good with the first action against a base, and not with others", async () => {
    const target = await veteran();
    const leader = await veteran();
    const joiner = await beginner();
    await allianceOf(leader, joiner);
    const rallyId = await rallyOn(target, leader);
    const starter = await beginner();
    await allianceOf(starter);

    const forfeits: Array<[Player, () => Promise<unknown>]> = [
        [joiner, () => post(joiner, `/rallies/${rallyId}/join`, { army })],
        [starter, () => rallyOn(target, starter)],
    ];
    const attacker = await beginner();
    forfeits.push([attacker, () => attack(attacker, target)]);
    const scouting = await beginner();
    forfeits.push([scouting, () => post(scouting, "/scouts", { baseId: target.id })]);

    for (const [player, act] of forfeits) {
        const spawnMarch = await post(player, "/marches", { spawnId: "spawn-1", army });
        expect(spawnMarch.statusCode, spawnMarch.body).toBe(201);
        expect(await protectionOf(player)).toMatchObject({ active: true, forfeitedAt: null });

        timestamp += 1000;
        const forfeitedAt = clock.now().toISOString();
        await act();
        expect(await protectionOf(player)).toMatchObject({ active: false, forfeitedAt });

        timestamp += 1000;
        expect(await protectionOf(player)).toMatchObject({ active: false, forfeitedAt });
        expect((await attack(await veteran(), player)).statusCode).toBe(201);
    }

    const march = (await read(attacker)).marches.find(({ targetBaseId }) => targetBaseId !== null)!;
    const recalled = await post(attacker, `/marches/${march.id}/recall`, {});
    expect(recalled.statusCode, recalled.body).toBe(200);
    expect(recalled.json<BaseView>().beginnerProtection).toMatchObject({ active: false });
});

it("judges a landing at its arrival, however late either side reads it", async () => {
    const outcomes = [];
    // Protection can't start under a march in play, so the test gives the defender its founding.
    for (const buildEndsAfterLandingMs of [-1, 0, 1]) {
        const attacker = await veteran();
        const defender = await veteran();
        const sent = await attack(attacker, defender);
        expect(sent.statusCode, sent.body).toBe(201);
        const { arrivesAt } = sent.json<BaseView>().marches[0];
        const endsAt = new Date(Date.parse(arrivesAt) + buildEndsAfterLandingMs);
        const job = { id: crypto.randomUUID(), buildingId: "storehouse", slot: 0 };
        const buildQueue = [{ ...job, targetLevel: 1, startedAt: clock.now(), endsAt }];
        await change(defender, { foundedAt: clock.now(), buildQueue });

        // Long after it, also after the protection's own end; the attacker replays the defender.
        timestamp += 2 * DAY_MS;
        const seen = (await read(attacker)).marches[0].result?.outcome;
        const saving = await post(defender, "/role", { roleId: "role-a" });
        expect(saving.statusCode, saving.body).toBe(200);
        const { reports } = (
            await app.inject({
                url: `/bases/${defender.id}/reports`,
                headers: defender.headers,
            })
        ).json<{ reports: Array<{ type: string; payload: { result: { outcome: string } } }> }>();
        const filed = reports.find(({ type }) => type === "base.attacked");
        expect(filed?.payload.result.outcome).toBe(seen);
        outcomes.push(seen);
    }
    expect(outcomes).toEqual(["fought", "fought", "no-target"]);
});
