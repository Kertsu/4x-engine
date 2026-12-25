import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { placeBase, shieldSourcesOf, type ContentPack } from "@4x-engine/core";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "operator" };
const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
const WAIT_SECONDS = 60;
const start = new Date("2026-01-01T00:00:00Z");

/**
 * 8 × 4 tiles in blocks of 2 × 2: eight blocks, all in the edge band. spawn-1 and node-1 take the
 * block at (6, 2), so a map holds seven bases.
 */
const MAP = {
    width: 8,
    height: 4,
    secondsPerTile: 10,
    baseSize: 2,
    spawns: [
        { id: "spawn-1", encounterId: "encounter-a", level: 1, x: 7, y: 3, respawnSeconds: 300 },
    ],
    nodes: [
        {
            id: "node-1",
            resource: "beta",
            amount: 300,
            ratePerHour: 3600,
            x: 6,
            y: 3,
            respawnSeconds: 600,
        },
    ],
};
const FREE_BLOCKS = 7;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let packDirectory: string;
let pack: ContentPack;
let now = start;

beforeAll(async () => {
    postgres = await startPostgres();
    packDirectory = await copyFixturePack();
    const basePath = join(packDirectory, "base.json");
    const settings = JSON.parse(await readFile(basePath, "utf8"));
    await writeFile(
        basePath,
        JSON.stringify({
            ...settings,
            rallyWaitSeconds: [WAIT_SECONDS],
            scoutSpeed: 3600,
            transferSpeed: 3600,
            grants: { marches: 3, scouts: 1, transfers: 1 },
        })
    );
    await writeFile(join(packDirectory, "map.json"), JSON.stringify(MAP));
    pack = loadContentPack(packDirectory);
}, 120_000);

afterAll(async () => {
    await rm(packDirectory, { recursive: true, force: true });
    await postgres?.stop();
});

/** A server on a new database, World 1 open, closed when the test ends. */
async function startWorld() {
    now = start;
    const databaseUrl = await postgres.createDatabase();
    const app = await createApp({
        databaseUrl,
        contentPackDir: packDirectory,
        authSecret: "test",
        adminToken: "admin",
        maintenanceToken: "maintenance",
        pruneMarginMs: 1000,
        clock: { now: () => now },
    });
    onTestFinished(() => app.close());
    const database = connectForTest(databaseUrl);
    const {
        rows: [first],
    } = await database.execute<{ id: string }>("select id from worlds");

    return { app, database, transactions: new PgUnitOfWork(database), firstWorld: first.id };
}

type World = Awaited<ReturnType<typeof startWorld>>;

async function openWorld(app: FastifyInstance): Promise<string> {
    const opened = await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
    expect(opened.statusCode).toBe(201);
    return opened.json<{ id: string }>().id;
}

async function signUp(app: FastifyInstance) {
    return (await createAccount(app)).headers;
}

function found(app: FastifyInstance, headers: object, worldId: string) {
    return app.inject({ method: "POST", url: "/bases", headers, payload: { worldId } });
}

/** A base in `worldId` with ten units at home. */
async function player({ app, transactions }: World, worldId: string) {
    const headers = await signUp(app);
    const founded = await found(app, headers, worldId);
    expect(founded.statusCode).toBe(201);
    const { id } = founded.json<{ id: string }>();
    await transactions.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({ ...base, units: { "unit-a": 10 }, resources: { alpha: 500 } });
    });
    const post = (path: string, payload: object) =>
        app.inject({ method: "POST", url: `/bases/${id}${path}`, headers, payload });

    return { id, headers, post };
}

type Player = Awaited<ReturnType<typeof player>>;

/** Founds an alliance led by `leader`, with `members` in it. */
async function ally(leader: Player, ...members: Array<Player>) {
    const founded = await leader.post("/alliance", { name: `alliance-${crypto.randomUUID()}` });
    expect(founded.statusCode).toBe(201);
    const { id: allianceId } = founded.json<{ id: string }>();
    for (const member of members) {
        expect((await member.post("/alliance/request", { allianceId })).statusCode).toBe(200);
        expect((await leader.post("/alliance/approve", { baseId: member.id })).statusCode).toBe(
            200
        );
    }
}

/**
 * Puts the base on another world's map at a free block there, as a visit in a war would: only
 * its map changes.
 */
async function moveToMap(database: Connection["db"], baseId: string, worldId: string) {
    const { rows } = await database.execute<{ x: number; y: number }>(
        `select x, y from bases where map_world_id = '${worldId}'`
    );
    const tile = placeBase(pack, baseId, rows);
    await database.execute(
        `update bases set map_world_id = '${worldId}', x = ${tile.x}, y = ${tile.y}
            where id = '${baseId}'`
    );
}

const advance = (seconds: number) => {
    now = new Date(now.getTime() + seconds * 1000);
};

/** The view of one world's map, as a player with no base there sees it. */
async function mapOf(app: FastifyInstance, worldId: string) {
    const map = await app.inject({ url: `/map?worldId=${worldId}`, headers: await signUp(app) });
    expect(map.statusCode).toBe(200);
    return map.json<{
        spawns: Array<{ id: string; up: boolean }>;
        nodes: Array<{ id: string; left: number; occupiedBy: string | null }>;
    }>();
}

/** Sends `units` of unit-a from the base to a spawn or node. */
async function send(sender: Player, target: object, units: number) {
    const sent = await sender.post("/marches", { ...target, army: { "unit-a": units } });
    expect(sent.statusCode).toBe(201);
}

async function reportsOf(app: FastifyInstance, { id, headers }: Player) {
    const answer = await app.inject({ url: `/bases/${id}/reports`, headers });
    return answer.json<{ reports: Array<{ type: string; payload: { result: object } }> }>().reports;
}

const errorOf = (response: { statusCode: number; json: () => { error: string } }) => ({
    status: response.statusCode,
    error: response.json().error,
});

/**
 * Holds an open transaction on its own connection that has run `statement`, rolled back when the
 * test ends without ending it, so a failing test never leaves a server waiting for it.
 */
async function holdTransaction(database: Connection["db"], statement: string) {
    const client = await database.$client.connect();
    let open = true;
    const end = async (outcome: "commit" | "rollback") => {
        if (open) {
            open = false;
            await client.query(outcome).finally(() => client.release());
        }
    };
    onTestFinished(() => end("rollback"));
    await client.query(`begin; ${statement}`);

    return { end };
}

it("founds on each world's own map, and a founding never waits for another world's", async () => {
    const world = await startWorld();
    const { app, database, firstWorld } = world;
    const secondWorld = await openWorld(app);
    // Every free block of World 1 taken by foundings that haven't committed yet.
    const blocks: Array<{ x: number; y: number }> = [];
    for (let index = 0; index < FREE_BLOCKS; index++) {
        blocks.push(placeBase(pack, crypto.randomUUID(), blocks));
    }
    const held = await holdTransaction(
        database,
        blocks
            .map(({ x, y }) => {
                const id = crypto.randomUUID();
                return `insert into accounts (id, created_at) values ('${id}', now());
                    insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
                        resources_at, buildings, x, y, version)
                    values ('${id}', '${id}', '${firstWorld}', '${firstWorld}', 'held ${x} ${y}',
                        '{}', now(), '{}', ${x}, ${y}, 1);`;
            })
            .join("\n")
    );

    // World 2's map is empty: the first base there gets the block its id picks on an empty map,
    // which World 1 holds too, and the others the rest, without waiting for World 1.
    const pioneer = await found(app, await signUp(app), secondWorld);
    expect(pioneer.statusCode).toBe(201);
    const { id, position, homeWorldId, mapWorldId } = pioneer.json();
    expect(position).toEqual(placeBase(pack, id, []));
    expect([homeWorldId, mapWorldId]).toEqual([secondWorld, secondWorld]);
    const settlers = await Promise.all(
        Array.from({ length: FREE_BLOCKS - 1 }, async () =>
            found(app, await signUp(app), secondWorld)
        )
    );
    expect(settlers.map(({ statusCode }) => statusCode)).toEqual(Array(FREE_BLOCKS - 1).fill(201));
    const secondTiles = [pioneer, ...settlers].map((answer) => answer.json().position);
    expect(secondTiles.toSorted(byTile)).toEqual(blocks.toSorted(byTile));
    expect(errorOf(await found(app, await signUp(app), secondWorld))).toEqual({
        status: 409,
        error: "MAP_FULL",
    });

    // A founding in World 1 does wait for the block it picked, then finds the map full.
    const late = found(app, await signUp(app), firstWorld);
    await expectSessions(database, "wait_event_type = 'Lock'", 1);
    await held.end("commit");
    expect(errorOf(await late)).toEqual({ status: 409, error: "MAP_FULL" });
    // With both of them full, a third world's map still takes its first base where its id points.
    const thirdWorld = await openWorld(app);
    const third = (await found(app, await signUp(app), thirdWorld)).json();
    expect(third.position).toEqual(placeBase(pack, third.id, []));

    // Each map shows its own bases only, each with its home world.
    const viewer = await signUp(app);
    for (const worldId of [firstWorld, secondWorld]) {
        const map = await app.inject({ url: `/map?worldId=${worldId}`, headers: viewer });
        expect(map.statusCode).toBe(200);
        const { bases } = map.json<{
            bases: Array<{ x: number; y: number; homeWorldId: string }>;
        }>();
        expect(bases.map(({ x, y }) => ({ x, y })).toSorted(byTile)).toEqual(
            blocks.toSorted(byTile)
        );
        expect(new Set(bases.map((base) => base.homeWorldId))).toEqual(new Set([worldId]));
    }
});

const byTile = (left: { x: number; y: number }, right: { x: number; y: number }) =>
    left.y - right.y || left.x - right.x;

it("shows any world's map to any signed-in player, and refuses an unknown world", async () => {
    const world = await startWorld();
    const { app, firstWorld } = world;
    const secondWorld = await openWorld(app);
    const resident = await player(world, secondWorld);
    // A player without a base anywhere.
    const stranger = await signUp(app);

    const map = await app.inject({ url: `/map?worldId=${secondWorld}`, headers: stranger });
    expect(map.statusCode).toBe(200);
    expect(map.json()).toMatchObject({
        worldId: secondWorld,
        width: MAP.width,
        bases: [{ id: resident.id, homeWorldId: secondWorld }],
    });
    expect(
        (await app.inject({ url: `/map?worldId=${firstWorld}`, headers: stranger })).json().bases
    ).toEqual([]);

    expect(errorOf(await app.inject({ url: "/map", headers: stranger })).status).toBe(400);
    expect(errorOf(await app.inject({ url: "/map?worldId=1", headers: stranger })).status).toBe(
        400
    );
    expect(
        errorOf(await app.inject({ url: `/map?worldId=${crypto.randomUUID()}`, headers: stranger }))
    ).toEqual({ status: 404, error: "UNKNOWN_WORLD" });
    expect((await app.inject({ url: `/map?worldId=${secondWorld}` })).statusCode).toBe(401);
});

it("refuses everything that walks between two maps with DIFFERENT_MAP, before other checks", async () => {
    const world = await startWorld();
    const { app, database, firstWorld } = world;
    const secondWorld = await openWorld(app);
    const [leader, member, rival] = [
        await player(world, firstWorld),
        await player(world, firstWorld),
        await player(world, firstWorld),
    ];
    await ally(leader, member);
    const stranger = await player(world, secondWorld);
    // In an alliance of its own, so it may start rallies.
    await ally(stranger);
    // A shield on the rival: a base on its map would hear TARGET_SHIELDED.
    await database.execute(
        `update bases set perks = '[{"itemId": "shield-1h", "startedAt": "${start.toISOString()}",
            "endsAt": "2026-01-01T01:00:00.000Z"}]' where id = '${rival.id}'`
    );
    // The leader's rally, on World 1's map.
    const rally = await leader.post("/rallies", {
        spawnId: "spawn-1",
        waitSeconds: WAIT_SECONDS,
        army: { "unit-a": 1 },
    });
    expect(rally.statusCode).toBe(201);
    const rallyId = rally.json().marches[0].rallyId;
    // The member visits World 2's map: still in the alliance, with its home world.
    await moveToMap(database, member.id, secondWorld);
    const army = { "unit-a": 1 };

    const refusals = {
        attack: await stranger.post("/marches", { baseId: rival.id, army }),
        attackAlly: await member.post("/marches", { baseId: leader.id, army }),
        rally: await stranger.post("/rallies", {
            baseId: rival.id,
            waitSeconds: WAIT_SECONDS,
            army,
        }),
        join: await member.post(`/rallies/${rallyId}/join`, { army }),
        scout: await stranger.post("/scouts", { baseId: rival.id }),
        reinforce: await member.post("/reinforcements", { baseId: leader.id, army }),
        transfer: await member.post("/transfers", {
            toBaseId: leader.id,
            resources: { alpha: 10 },
        }),
    };
    for (const [action, answer] of Object.entries(refusals)) {
        expect({ action, ...errorOf(answer) }).toEqual({
            action,
            status: 409,
            error: "DIFFERENT_MAP",
        });
    }

    // Unknown targets and the sender itself are refused as before.
    const unknown = crypto.randomUUID();
    expect(errorOf(await stranger.post("/marches", { baseId: unknown, army })).error).toBe(
        "UNKNOWN_BASE"
    );
    expect(errorOf(await stranger.post("/scouts", { baseId: stranger.id })).error).toBe(
        "UNKNOWN_BASE"
    );
    expect(
        errorOf(await member.post("/transfers", { toBaseId: member.id, resources: { alpha: 1 } }))
            .error
    ).toBe("CANNOT_TRANSFER_TO_SELF");
    // On one map, the other rules answer again.
    expect(errorOf(await leader.post("/marches", { baseId: rival.id, army })).error).toBe(
        "TARGET_SHIELDED"
    );
    // Nothing was sent: every unit of the refused senders is still at home.
    for (const sender of [stranger, member]) {
        const base = await app.inject({ url: `/bases/${sender.id}`, headers: sender.headers });
        expect(base.json()).toMatchObject({ units: { "unit-a": 10 }, marches: [] });
    }
});

it("lets alliance actions that don't walk work across maps", async () => {
    const world = await startWorld();
    const { app, database, firstWorld } = world;
    const secondWorld = await openWorld(app);
    const leader = await player(world, firstWorld);
    const member = await player(world, firstWorld);
    await ally(leader, member);
    // The leader visits World 2's map.
    await moveToMap(database, leader.id, secondWorld);

    const posted = await leader.post("/alliance/announcements", { text: "from afar" });
    expect(posted.statusCode).toBe(201);
    const feed = await app.inject({
        url: `/bases/${member.id}/alliance/announcements`,
        headers: member.headers,
    });
    expect(feed.json().announcements).toEqual([
        expect.objectContaining({ text: "from afar", authorBaseId: leader.id }),
    ]);
    const left = await member.post("/alliance/leave", {});
    expect(left.statusCode).toBe(200);
});

it("checks the map on the rows it locked, not on what it read before", async () => {
    const world = await startWorld();
    const { app, database, firstWorld } = world;
    const secondWorld = await openWorld(app);
    const attacker = await player(world, firstWorld);
    const target = await player(world, firstWorld);
    const army = { "unit-a": 1 };

    // The target leaves for World 2's map while the attack waits for its row.
    const {
        rows: [home],
    } = await database.execute<{ x: number; y: number }>(
        `select x, y from bases where id = '${target.id}'`
    );
    const away = placeBase(pack, target.id, []);
    const leaving = await holdTransaction(
        database,
        `update bases set map_world_id = '${secondWorld}', x = ${away.x}, y = ${away.y}
            where id = '${target.id}'`
    );
    const attack = attacker.post("/marches", { baseId: target.id, army });
    await expectSessions(database, "wait_event_type = 'Lock'", 1);
    await leaving.end("commit");
    expect(errorOf(await attack)).toEqual({ status: 409, error: "DIFFERENT_MAP" });

    // And comes back to its tile while the next one waits: that one goes.
    const coming = await holdTransaction(
        database,
        `update bases set map_world_id = '${firstWorld}', x = ${home.x}, y = ${home.y}
            where id = '${target.id}'`
    );
    const again = attacker.post("/marches", { baseId: target.id, army });
    await expectSessions(database, "wait_event_type = 'Lock'", 1);
    await coming.end("commit");
    expect((await again).statusCode).toBe(201);
});

it("refuses to migrate a database with bases or rallies, rather than guess their map", async () => {
    const history = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    const migration = history.findIndex((name) => name.endsWith("_bases_on_world_maps.sql"));
    expect(migration).toBeGreaterThan(0);
    const id = "00000000-0000-0000-0000-000000000001";
    const rows = {
        base: `INSERT INTO worlds (id, number, name, opened_at) VALUES ('${id}', 1, 'W', now());
            INSERT INTO accounts (id, name, created_at) VALUES ('${id}', 'a', now());
            INSERT INTO bases (id, account_id, home_world_id, name, resources, resources_at,
                buildings, x, y, version)
            VALUES ('${id}', '${id}', '${id}', 'a', '{}', now(), '{}', 0, 0, 0);`,
        rally: `INSERT INTO rallies (id, alliance_id, target, leader_base_id, leader, started_at,
                launch_at, arrives_at)
            VALUES ('${id}', '${id}', '{}', '${id}', '{}', now(), now(), now());`,
    };

    for (const statements of Object.values(rows)) {
        const database = connectForTest(await postgres.createDatabase());
        for (const file of history.slice(0, migration)) {
            await database.execute(await readFile(join(migrations, file), "utf8"));
        }
        await database.execute(statements);

        await expect(
            database.execute(await readFile(join(migrations, history[migration]), "utf8"))
        ).rejects.toMatchObject({
            cause: {
                message:
                    "Bases now stand on their world's map: empty the database before this migration.",
            },
        });
    }
});

it("keeps a state of each spawn and node per world, and sends troops to the sender's", async () => {
    const world = await startWorld();
    const { app, firstWorld } = world;
    const secondWorld = await openWorld(app);
    const [hunter, gatherer] = [await player(world, firstWorld), await player(world, firstWorld)];
    const [rival, settler] = [await player(world, secondWorld), await player(world, secondWorld)];

    // World 1's spawn-1 falls and its node-1 is taken, with nothing on World 2's map.
    expect(
        (await hunter.post("/marches", { spawnId: "spawn-1", army: { "unit-a": 5 } })).statusCode
    ).toBe(201);
    expect(
        (await gatherer.post("/marches", { nodeId: "node-1", army: { "unit-a": 3 } })).statusCode
    ).toBe(201);
    advance(100);
    // The map waits for nobody and this server has no worker, so the hunter's own read lands it.
    await reportsOf(app, hunter);
    await reportsOf(app, gatherer);
    const [first, second] = [await mapOf(app, firstWorld), await mapOf(app, secondWorld)];
    expect(first.spawns[0]).toMatchObject({ id: "spawn-1", up: false });
    expect(first.nodes[0]).toMatchObject({ id: "node-1", occupiedBy: gatherer.id });
    expect(second.spawns[0]).toMatchObject({ id: "spawn-1", up: true });
    expect(second.nodes[0]).toMatchObject({ id: "node-1", left: 300, occupiedBy: null });

    // World 2's players reach World 2's spawn-1 and node-1: up and free there.
    expect(
        (await rival.post("/marches", { spawnId: "spawn-1", army: { "unit-a": 5 } })).statusCode
    ).toBe(201);
    expect(
        (await settler.post("/marches", { nodeId: "node-1", army: { "unit-a": 3 } })).statusCode
    ).toBe(201);
    advance(100);
    await reportsOf(app, settler);
    expect((await mapOf(app, secondWorld)).nodes[0]).toMatchObject({ occupiedBy: settler.id });
    expect((await mapOf(app, firstWorld)).nodes[0]).toMatchObject({ occupiedBy: gatherer.id });

    advance(1000);
    for (const hunting of [hunter, rival]) {
        expect(await reportsOf(app, hunting)).toEqual([
            expect.objectContaining({
                type: "march.fought",
                payload: expect.objectContaining({
                    result: expect.objectContaining({ winner: "attacker" }),
                }),
            }),
        ]);
    }
    for (const gathering of [gatherer, settler]) {
        expect((await reportsOf(app, gathering)).map(({ type }) => type)).toEqual([
            "march.gathered",
        ]);
    }
});

it("keeps what is left of each world's node through maintenance, and finds spawns by world", async () => {
    const world = await startWorld();
    const { app, database, firstWorld } = world;
    const secondWorld = await openWorld(app);
    const [hunter, gatherer] = [await player(world, firstWorld), await player(world, firstWorld)];
    const [rival, latecomer, settler] = [
        await player(world, secondWorld),
        await player(world, secondWorld),
        await player(world, secondWorld),
    ];
    const spawn = { spawnId: "spawn-1" };
    const node = { nodeId: "node-1" };

    // Every leg takes at most 70 seconds. In World 1 the hunter wins at once, and again after
    // spawn-1 is back; the gatherer empties node-1 and comes back after it refilled. In World 2
    // the rival wins and the latecomer finds spawn-1 gone; the settler leaves node-1 part full.
    await send(hunter, spawn, 5);
    await send(gatherer, node, 3);
    await send(rival, spawn, 5);
    await send(settler, node, 1);
    advance(150);
    await send(latecomer, spawn, 5);
    advance(350);
    await send(hunter, spawn, 5);
    advance(600);
    await send(gatherer, node, 1);
    advance(2000);

    const pruned = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(pruned.statusCode).toBe(200);
    // What is left of each world's node is its own: World 1's was emptied and gathered from again.
    const nodes = await database.select().from(schema.mapPoints);
    const nodeOf = (worldId: string) =>
        nodes.find((point) => point.worldId === worldId && point.pointId === "node:node-1");
    expect(nodeOf(firstWorld)).toMatchObject({ left: 200, holder: null });
    expect(nodeOf(secondWorld)).toMatchObject({ left: 200, holder: null });
    expect(nodeOf(firstWorld)!.asOf > nodeOf(secondWorld)!.asOf).toBe(true);
    // What World 2's players saw stays as it was.
    expect((await reportsOf(app, latecomer)).map(({ type }) => type)).toEqual(["march.no-target"]);
    expect((await reportsOf(app, rival)).map(({ type }) => type)).toEqual(["march.fought"]);
    expect((await mapOf(app, secondWorld)).nodes[0].left).toBeLessThan(300);
});

it("refuses to migrate a database with arrivals at spawns or nodes", async () => {
    const history = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    const migration = history.findIndex((name) => name.endsWith("_spawns_and_nodes_per_world.sql"));
    expect(migration).toBeGreaterThan(0);
    const id = "00000000-0000-0000-0000-000000000001";
    const rows = {
        spawn: `INSERT INTO spawn_arrivals (spawn_id, march_id, arrives_at, army, modifiers)
            VALUES ('spawn-1', '${id}', now(), '{}', '[]');`,
        node: `INSERT INTO node_arrivals (node_id, march_id, base_id, arrives_at, army, modifiers,
                load_percent, speed_percent)
            VALUES ('node-1', '${id}', '${id}', now(), '{}', '[]', 0, 0);`,
    };

    for (const statements of Object.values(rows)) {
        const database = connectForTest(await postgres.createDatabase());
        for (const file of history.slice(0, migration)) {
            await database.execute(await readFile(join(migrations, file), "utf8"));
        }
        await database.execute(statements);

        await expect(
            database.execute(await readFile(join(migrations, history[migration]), "utf8"))
        ).rejects.toMatchObject({
            cause: {
                message:
                    "Spawns and nodes now have a state per world: empty the database before this migration.",
            },
        });
    }
});

it("reads only the memberships of the bases on the map it shows, in order of their tiles", async () => {
    const world = await startWorld();
    const { app, database, transactions, firstWorld } = world;
    const secondWorld = await openWorld(app);
    // World 2: 40,000 bases of one alliance, anchored off its map. World 1: three bases at
    // (4, 0), (0, 2) and (0, 0), the first two in an alliance. Not analyzed, as right after many
    // sign-ups: what is read must not depend on the planner's statistics.
    await database.execute(`
        create temporary table seeds as
        select gen_random_uuid() as id, number,
            case when number <= 3 then '${firstWorld}'::uuid else '${secondWorld}'::uuid end
                as world_id,
            case number when 1 then 4 when 2 then 0 when 3 then 0 else -number end as x,
            case number when 1 then 0 when 2 then 2 when 3 then 0 else -number end as y
        from generate_series(1, 40003) as number;
        insert into accounts (id, created_at) select id, now() from seeds;
        insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
            resources_at, buildings, x, y, version)
        select id, id, world_id, world_id, 'seed ' || number, '{}', now(), '{}', x, y, 1
        from seeds;
        insert into alliances (id, name, world_id, tag, leader_base_id, created_at)
        select gen_random_uuid(), 'alliance', world_id, case when number = 1 then 'ONE' else 'TWO' end,
            id, now()
        from seeds where number in (1, 4);
        insert into alliance_memberships (base_id, alliance_id, joined_at)
        select seeds.id, alliances.id, now() from seeds
        join alliances on alliances.world_id = seeds.world_id
        where seeds.number <> 3;
    `);

    const { bases, membershipsRead } = await transactions.run(async (repositories) => {
        const db: Connection["db"] = Reflect.get(repositories.accounts, "db");
        // Postgres adds up what a session read, also over earlier transactions.
        const countRows = async () => {
            const { rows } = await db.execute<{ count: number }>(`
                select (seq_tup_read + coalesce(idx_tup_fetch, 0))::int as count
                from pg_stat_xact_user_tables where relname = 'alliance_memberships'
            `);
            return rows[0]?.count ?? 0;
        };
        const before = await countRows();
        const shown = await repositories.bases.mapBases(firstWorld, shieldSourcesOf(pack).parts);
        return { bases: shown, membershipsRead: (await countRows()) - before };
    });

    expect(membershipsRead).toBeLessThanOrEqual(2);
    expect(bases.map(({ x, y, allianceTag }) => ({ x, y, allianceTag }))).toEqual([
        { x: 0, y: 0, allianceTag: null },
        { x: 0, y: 2, allianceTag: "ONE" },
        { x: 4, y: 0, allianceTag: "ONE" },
    ]);
});
