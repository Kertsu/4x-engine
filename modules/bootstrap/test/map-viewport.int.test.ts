import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "operator" };
const WAIT_SECONDS = 60;
const start = new Date("2026-01-01T00:00:00Z");

/**
 * 25 × 15 tiles in blocks of 2 × 2: the last column and row hold no base, but spawns and nodes
 * stand there and on the other edges too.
 */
const MAP = {
    width: 25,
    height: 15,
    secondsPerTile: 2,
    baseSize: 2,
    spawns: [
        { id: "spawn-1", encounterId: "encounter-a", level: 1, x: 0, y: 0, respawnSeconds: 300 },
        { id: "spawn-2", encounterId: "encounter-a", level: 2, x: 12, y: 7, respawnSeconds: 300 },
        { id: "spawn-3", encounterId: "encounter-a", level: 1, x: 24, y: 14, respawnSeconds: 200 },
        { id: "spawn-4", encounterId: "encounter-a", level: 2, x: 5, y: 13, respawnSeconds: 400 },
    ],
    nodes: [
        { id: "node-1", resource: "beta", amount: 300, ratePerHour: 3600, x: 24, y: 0 },
        { id: "node-2", resource: "beta", amount: 200, ratePerHour: 7200, x: 13, y: 8 },
        { id: "node-3", resource: "alpha", amount: 500, ratePerHour: 3600, x: 0, y: 14 },
        { id: "node-4", resource: "alpha", amount: 150, ratePerHour: 3600, x: 18, y: 5 },
    ].map((node) => ({ ...node, respawnSeconds: 500 })),
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let packDirectory: string;
let now = start;

beforeAll(async () => {
    postgres = await startPostgres();
    packDirectory = await copyFixturePack();
    const basePath = join(packDirectory, "base.json");
    const settings = JSON.parse(await readFile(basePath, "utf8"));
    await writeFile(
        basePath,
        JSON.stringify({ ...settings, rallyWaitSeconds: [WAIT_SECONDS], grants: { marches: 4 } })
    );
    await writeFile(join(packDirectory, "map.json"), JSON.stringify(MAP));
}, 120_000);

afterAll(async () => {
    await rm(packDirectory, { recursive: true, force: true });
    await postgres?.stop();
});

/** A server on a new database with World 1 open, on the pack in `contentPackDir`. */
async function startWorld(contentPackDir = packDirectory) {
    now = start;
    const databaseUrl = await postgres.createDatabase();
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        adminToken: "admin",
        clock: { now: () => now },
    });
    onTestFinished(() => app.close());
    const database = connectForTest(databaseUrl);
    const {
        rows: [first],
    } = await database.execute<{ id: string }>("select id from worlds");
    const viewer = (await createAccount(app)).headers;

    return {
        app,
        database,
        transactions: new PgUnitOfWork(database),
        firstWorld: first.id,
        viewer,
    };
}

type World = Awaited<ReturnType<typeof startWorld>>;

async function openWorld(app: FastifyInstance): Promise<string> {
    const opened = await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
    expect(opened.statusCode).toBe(201);
    return opened.json<{ id: string }>().id;
}

/** A base in `worldId` with `units` of unit-a at home. */
async function player({ app, transactions }: World, worldId: string, units = 10) {
    const { headers } = await createAccount(app);
    const founded = await app.inject({
        method: "POST",
        url: "/bases",
        headers,
        payload: { worldId },
    });
    expect(founded.statusCode).toBe(201);
    const { id } = founded.json<{ id: string }>();
    await transactions.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({ ...base, units: { "unit-a": units } });
    });
    const post = (path: string, payload: object) =>
        app.inject({ method: "POST", url: `/bases/${id}${path}`, headers, payload });

    return { id, headers, post };
}

type Player = Awaited<ReturnType<typeof player>>;

/**
 * A base in `worldId`, moved to `tile` at once. Founding picks a free spot by chance, so a base
 * founded before the others are on their tiles could stand on one of them.
 */
async function playerAt(world: World, worldId: string, { x, y }: { x: number; y: number }) {
    const founded = await player(world, worldId);
    await world.database.execute(`update bases set x = ${x}, y = ${y} where id = '${founded.id}'`);
    return founded;
}

type Marker = { id: string; x: number; y: number };
type MapAnswer = {
    worldId: string;
    asOf: string;
    width: number;
    bases: Array<Marker>;
    spawns: Array<{ id: string; x: number; y: number; up: boolean }>;
    nodes: Array<{ id: string; x: number; y: number; occupiedBy: string | null }>;
};

function getMap({ app, viewer }: World, query: string) {
    return app.inject({ url: `/map?${query}`, headers: viewer });
}

async function viewOf(world: World, worldId: string, rectangle = "") {
    const answer = await getMap(world, `worldId=${worldId}${rectangle}`);
    expect(answer.statusCode).toBe(200);
    return answer.json<MapAnswer>();
}

function info({ app, viewer }: World, query: string) {
    return app.inject({ url: `/map/info${query}`, headers: viewer });
}

const ids = (items: Array<{ id: string }>) => items.map(({ id }) => id).toSorted();

const errorOf = (response: { statusCode: number; json: () => { error: string } }) => ({
    status: response.statusCode,
    error: response.json().error,
});

it("shows only the bases, spawns and nodes of the rectangle, on the requested world", async () => {
    const world = await startWorld();
    const { firstWorld } = world;
    const secondWorld = await openWorld(world.app);
    // A 2 × 2 base anchored at (4, 2) covers x 4–5 and y 2–3.
    const corner = await playerAt(world, firstWorld, { x: 4, y: 2 });
    const middle = await playerAt(world, firstWorld, { x: 8, y: 8 });
    const edge = await playerAt(world, firstWorld, { x: 22, y: 12 });
    const elsewhere = await playerAt(world, secondWorld, { x: 4, y: 2 });
    const inside = (rectangle: string) => viewOf(world, firstWorld, rectangle);

    // Only its lower right tile in the rectangle: the base starts left of and above it.
    const partly = await inside("&x=5&y=3&width=4&height=1");
    expect(ids(partly.bases)).toEqual([corner.id]);
    expect(partly).toMatchObject({ worldId: firstWorld, width: 25, spawns: [], nodes: [] });
    // One tile right of the base, and one below it: not in.
    expect((await inside("&x=6&y=0&width=2&height=4")).bases).toEqual([]);
    expect((await inside("&x=0&y=4&width=6&height=4")).bases).toEqual([]);
    // Its first tile is the rectangle's last: in.
    expect(ids((await inside("&x=0&y=0&width=5&height=3")).bases)).toEqual([corner.id]);

    // Spawns and nodes by their tile; the right and bottom edge of the rectangle are outside.
    const around = await inside("&x=12&y=7&width=2&height=2");
    expect(ids(around.spawns)).toEqual(["spawn-2"]);
    expect(ids(around.nodes)).toEqual(["node-2"]);
    expect(ids(around.bases)).toEqual([]);
    expect((await inside("&x=10&y=5&width=2&height=2")).spawns).toEqual([]);

    // Past the edge it is clamped: the last row and column, and the base before them.
    const past = await inside("&x=22&y=12&width=100&height=100");
    expect(ids(past.bases)).toEqual([edge.id]);
    expect(ids(past.spawns)).toEqual(["spawn-3"]);
    // Wholly outside the map: nothing, and no error.
    const outside = await inside("&x=25&y=0&width=5&height=5");
    expect([outside.bases, outside.spawns, outside.nodes]).toEqual([[], [], []]);
    expect((await inside("&x=0&y=15&width=1&height=1")).bases).toEqual([]);

    // The other world's map has its own base on the same tile, and only that.
    expect(ids((await viewOf(world, secondWorld, "&x=4&y=2&width=1&height=1")).bases)).toEqual([
        elsewhere.id,
    ]);
    // Without a rectangle, the whole map as before.
    const whole = await viewOf(world, firstWorld);
    expect(ids(whole.bases)).toEqual(ids([corner, middle, edge]));
    expect(ids(whole.spawns)).toEqual(ids(MAP.spawns));
    expect(ids(whole.nodes)).toEqual(ids(MAP.nodes));
});

it("refuses a rectangle that isn't four whole numbers given once with INVALID_VIEWPORT", async () => {
    const world = await startWorld();
    const { firstWorld } = world;
    const refused = [
        "&x=0&y=0&width=0&height=1",
        "&x=0&y=0&width=1&height=0",
        "&x=-1&y=0&width=1&height=1",
        "&x=0&y=0&width=-5&height=1",
        "&x=0.5&y=0&width=1&height=1",
        "&x=0&y=0&width=1.0&height=1",
        "&x=0&y=0&width=1e3&height=1",
        "&x=0&y=0&width=+1&height=1",
        "&x=0&y=0&width=0x10&height=1",
        "&x=&y=0&width=1&height=1",
        "&x&y=0&width=1&height=1",
        "&x=a&y=0&width=1&height=1",
        "&x=1&x=2&y=0&width=1&height=1",
        "&x=0&y=0&width=99999999999999999999&height=1",
        "&x=9007199254740992&y=0&width=1&height=1",
        "&x=0&y=0&width=1",
        "&x=0",
        "&height=3",
    ];
    for (const rectangle of refused) {
        expect({
            rectangle,
            ...errorOf(await getMap(world, `worldId=${firstWorld}${rectangle}`)),
        }).toEqual({ rectangle, status: 400, error: "INVALID_VIEWPORT" });
    }

    // The largest safe numbers are clamped like any other; leading zeros are plain digits.
    const largest = Number.MAX_SAFE_INTEGER;
    expect(
        (await getMap(world, `worldId=${firstWorld}&x=0&y=0&width=${largest}&height=${largest}`))
            .statusCode
    ).toBe(200);
    expect(
        (await viewOf(world, firstWorld, "&x=012&y=007&width=01&height=1")).spawns.map(
            ({ id }) => id
        )
    ).toEqual(["spawn-2"]);
    // The world is checked as before, after the rectangle.
    expect(
        errorOf(await getMap(world, `worldId=${crypto.randomUUID()}&x=0&y=0&width=1&height=1`))
    ).toEqual({ status: 404, error: "UNKNOWN_WORLD" });
    expect((await world.app.inject({ url: `/map?worldId=${firstWorld}&x=0` })).statusCode).toBe(
        401
    );
});

it("caps the tiles of one request after clamping, the whole map without a rectangle too", async () => {
    const capped = await copyFixturePack();
    onTestFinished(() => rm(capped, { recursive: true, force: true }));
    await writeFile(join(capped, "map.json"), JSON.stringify({ ...MAP, maxViewportArea: 50 }));
    const world = await startWorld(capped);
    const { firstWorld } = world;
    const status = async (query: string) =>
        errorOf(await getMap(world, `worldId=${firstWorld}${query}`));

    expect(
        (await getMap(world, `worldId=${firstWorld}&x=0&y=0&width=10&height=5`)).statusCode
    ).toBe(200);
    expect(await status("&x=0&y=0&width=17&height=3")).toEqual({
        status: 400,
        error: "VIEWPORT_TOO_LARGE",
    });
    // 100 × 100 asked for, 5 × 5 on the map; 51 × 1 is 25 × 1 on it.
    for (const rectangle of ["&x=20&y=10&width=100&height=100", "&x=0&y=0&width=51&height=1"]) {
        expect((await getMap(world, `worldId=${firstWorld}${rectangle}`)).statusCode).toBe(200);
    }
    expect(await status("")).toEqual({ status: 400, error: "VIEWPORT_TOO_LARGE" });
    // An invalid rectangle is that first.
    expect(await status("&x=0&y=0&width=0&height=100")).toEqual({
        status: 400,
        error: "INVALID_VIEWPORT",
    });
});

it("tells signed-in players the map's static facts at /map/info, with the cap if there is one", async () => {
    const capped = await copyFixturePack();
    onTestFinished(() => rm(capped, { recursive: true, force: true }));
    await writeFile(join(capped, "map.json"), JSON.stringify({ ...MAP, maxViewportArea: 50 }));
    const facts = { width: 25, height: 15, baseSize: 2, secondsPerTile: 2 };

    const open = await startWorld();
    const answer = await info(open, `?worldId=${open.firstWorld}`);
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toStrictEqual({ worldId: open.firstWorld, ...facts });
    // Any world, the same facts; an unknown one as on /map, and only for a signed-in player.
    const secondWorld = await openWorld(open.app);
    expect((await info(open, `?worldId=${secondWorld}`)).json()).toStrictEqual({
        worldId: secondWorld,
        ...facts,
    });
    expect(errorOf(await info(open, `?worldId=${crypto.randomUUID()}`))).toEqual({
        status: 404,
        error: "UNKNOWN_WORLD",
    });
    expect(errorOf(await info(open, ""))).toEqual({ status: 400, error: "BAD_REQUEST" });
    expect(errorOf(await info(open, "?worldId=1"))).toEqual({ status: 400, error: "BAD_REQUEST" });
    expect(
        (await open.app.inject({ url: `/map/info?worldId=${open.firstWorld}` })).statusCode
    ).toBe(401);

    const limited = await startWorld(capped);
    expect((await info(limited, `?worldId=${limited.firstWorld}`)).json()).toStrictEqual({
        worldId: limited.firstWorld,
        ...facts,
        maxViewportArea: 50,
    });
});

/** A small, seeded pseudo-random generator, so a failing run can be repeated by its seed. */
function randomFrom(seed: number) {
    let state = seed;
    const next = () => {
        state = (state + 0x6d2b79f5) | 0;
        let value = Math.imul(state ^ (state >>> 15), 1 | state);
        value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    const below = (limit: number) => Math.floor(next() * limit);
    const pick = <T>(items: ReadonlyArray<T>): T => items[below(items.length)];

    return { below, pick };
}

/** What a rectangle of the whole map holds, worked out here from the whole-map answer. */
function cut(whole: MapAnswer, rectangle: { x: number; y: number; width: number; height: number }) {
    const { x, y, width, height } = rectangle;
    const holds = (tile: { x: number; y: number }) =>
        tile.x >= x && tile.x < x + width && tile.y >= y && tile.y < y + height;
    const reaches = (base: Marker) =>
        base.x < x + width &&
        base.x + MAP.baseSize > x &&
        base.y < y + height &&
        base.y + MAP.baseSize > y;

    return {
        ...whole,
        bases: whole.bases.filter(reaches),
        spawns: whole.spawns.filter(holds),
        nodes: whole.nodes.filter(holds),
    };
}

const byId = (answer: MapAnswer) => ({
    ...answer,
    bases: answer.bases.toSorted((left, right) => left.id.localeCompare(right.id)),
});

it.each([1, 2, 3])(
    "gives the same bases, spawns and nodes as the whole map at any instant (seed %i)",
    async (seed) => {
        const random = randomFrom(seed);
        const world = await startWorld();
        const worlds = [world.firstWorld, await openWorld(world.app)];
        // Per world, two alliances of three and one base on its own.
        const players: Array<{ worldId: string; team: number | null; player: Player }> = [];
        for (const worldId of worlds) {
            for (const team of [0, 1]) {
                const [leader, ...members] = [
                    await player(world, worldId, 40),
                    await player(world, worldId, 40),
                    await player(world, worldId, 40),
                ];
                const founded = await leader.post("/alliance", {
                    name: `alliance-${crypto.randomUUID()}`,
                });
                expect(founded.statusCode).toBe(201);
                const { id: allianceId } = founded.json<{ id: string }>();
                for (const member of members) {
                    expect(
                        (await member.post("/alliance/request", { allianceId })).statusCode
                    ).toBe(200);
                    expect(
                        (await leader.post("/alliance/approve", { baseId: member.id })).statusCode
                    ).toBe(200);
                }
                for (const each of [leader, ...members]) {
                    players.push({ worldId, team, player: each });
                }
            }
            players.push({ worldId, team: null, player: await player(world, worldId, 40) });
        }
        const seen = { joins: 0, alliedGathers: 0, down: 0, occupied: 0 };
        const army = () => ({ "unit-a": 1 + random.below(6) });

        /**
         * One random action: a march to a spawn, a gather, a rally that allies may join, a recall
         * or, rarely, a leave.
         */
        const act = async () => {
            const { worldId, team, player: actor } = random.pick(players);
            const choice = random.below(20);
            let answer;
            if (choice < 7) {
                answer = await actor.post("/marches", {
                    spawnId: random.pick(MAP.spawns).id,
                    army: army(),
                });
            } else if (choice < 13) {
                // Most gathers go to a node an ally holds, if there is one, where they don't fight.
                const teamOf = (baseId: string) =>
                    players.find((entry) => entry.player.id === baseId)?.team;
                const held = (await viewOf(world, worldId)).nodes.filter(
                    (node) =>
                        node.occupiedBy !== null &&
                        node.occupiedBy !== actor.id &&
                        team !== null &&
                        teamOf(node.occupiedBy) === team
                );
                const toAlly = held.length > 0 && random.below(4) > 0;
                answer = await actor.post("/marches", {
                    nodeId: random.pick(toAlly ? held : MAP.nodes).id,
                    army: army(),
                });
                seen.alliedGathers += toAlly && answer.statusCode === 201 ? 1 : 0;
            } else if (choice < 16) {
                answer = await actor.post("/rallies", {
                    spawnId: random.pick(MAP.spawns).id,
                    waitSeconds: WAIT_SECONDS,
                    army: army(),
                });
                if (answer.statusCode !== 201) {
                    expect(answer.statusCode).toBeLessThan(500);
                    return;
                }
                // Up to two of its allies join at once, before the rally leaves.
                const rallyId = answer.json().marches.at(-1).rallyId;
                const allies = players.filter(
                    (entry) =>
                        entry.worldId === worldId && entry.team === team && entry.player !== actor
                );
                for (let count = random.below(3); count > 0 && allies.length > 0; count--) {
                    const joined = await random
                        .pick(allies)
                        .player.post(`/rallies/${rallyId}/join`, { army: army() });
                    expect(joined.statusCode).toBeLessThan(500);
                    seen.joins += joined.statusCode === 201 ? 1 : 0;
                }
            } else if (choice < 19) {
                const base = await world.app.inject({
                    url: `/bases/${actor.id}`,
                    headers: actor.headers,
                });
                const out = base
                    .json<{ marches: Array<{ id: string; phase: string }> }>()
                    .marches.filter(
                        (march) => march.phase !== "returning" && march.phase !== "done"
                    );
                if (out.length === 0) {
                    return;
                }
                answer = await actor.post(`/marches/${random.pick(out).id}/recall`, {});
            } else {
                answer = await actor.post("/alliance/leave", {});
            }
            // Refusals (no units left, a full slot, a rally gone) are part of the game.
            expect(answer.statusCode).toBeLessThan(500);
        };

        // Bases found random places, so the random actions may bring no gather to a node an ally
        // holds. One is sent first, so that every run has it.
        const [holder, ally] = players.map((entry) => entry.player);
        const gather = { nodeId: "node-3", army: { "unit-a": 3 } };
        const sent = await holder.post("/marches", gather);
        expect(sent.statusCode).toBe(201);
        now = new Date(sent.json<{ marches: Array<{ arrivesAt: string }> }>().marches[0].arrivesAt);
        await world.app.inject({ url: `/bases/${holder.id}`, headers: holder.headers });
        expect((await viewOf(world, world.firstWorld)).nodes).toContainEqual(
            expect.objectContaining({ id: gather.nodeId, occupiedBy: holder.id })
        );
        expect((await ally.post("/marches", gather)).statusCode).toBe(201);
        seen.alliedGathers++;

        let compared = 0;
        for (let round = 0; round < 6; round++) {
            for (let step = 0; step < 12; step++) {
                await act();
                now = new Date(now.getTime() + random.below(90) * 1000);
            }
            // The map waits for nobody and this server has no worker: these reads land what is due.
            for (const { player: owner } of players) {
                await world.app.inject({ url: `/bases/${owner.id}`, headers: owner.headers });
            }
            for (const worldId of worlds) {
                const whole = await viewOf(world, worldId);
                seen.down += whole.spawns.filter((spawn) => !spawn.up).length;
                seen.occupied += whole.nodes.filter((node) => node.occupiedBy).length;
                for (let index = 0; index < 25; index++) {
                    const rectangle = {
                        x: random.below(MAP.width + 3),
                        y: random.below(MAP.height + 3),
                        width: 1 + random.below(index < 15 ? 6 : MAP.width + 3),
                        height: 1 + random.below(index < 15 ? 6 : MAP.height + 3),
                    };
                    const query = Object.entries(rectangle)
                        .map(([key, value]) => `&${key}=${value}`)
                        .join("");
                    const part = await viewOf(world, worldId, query);
                    expect({ rectangle, ...byId(part) }).toEqual({
                        rectangle,
                        ...byId(cut(whole, rectangle)),
                    });
                    compared++;
                }
            }
        }
        expect(compared).toBe(6 * 2 * 25);
        // The marches did reach what the map shows: fallen spawns, held nodes, joined rallies and
        // allies at a held node.
        expect(seen).toEqual({
            joins: expect.toSatisfy((count: number) => count > 0),
            alliedGathers: expect.toSatisfy((count: number) => count > 0),
            down: expect.toSatisfy((count: number) => count > 0),
            occupied: expect.toSatisfy((count: number) => count > 0),
        });
    }
);
