import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildApi } from "@4x-engine/api";
import { createServices, DomainEventBus, type BaseView } from "@4x-engine/application";
import {
    EDGE_BAND,
    foundBase,
    type ContentPack,
    type Tile,
    type UnitOfWork,
    type Work,
} from "@4x-engine/core";
import {
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    type Connection,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { copyFixturePack, unbootedPack } from "./content-packs.js";
import { createApp, TEST_API, TEST_AUTH, withActionKeys } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** 24 × 24 blocks of one tile, without spawns or nodes: 176 in the edge band, 400 inside. */
const MAP = { width: 24, height: 24, secondsPerTile: 1, baseSize: 1, spawns: [], nodes: [] };
const BLOCKS = Array.from({ length: MAP.width * MAP.height }, (_, index) => ({
    x: index % MAP.width,
    y: Math.floor(index / MAP.width),
}));
const inBand = ({ x, y }: Tile) =>
    Math.min(x, y, MAP.width - 1 - x, MAP.height - 1 - y) < EDGE_BAND;
const BAND = BLOCKS.filter(inBand);
const INSIDE = BLOCKS.filter((block) => !inBand(block));
const key = ({ x, y }: Tile) => `${x},${y}`;

/**
 * `tiles` in an order that looks random but is the same in every run: a linear congruential
 * generator drives a Fisher-Yates shuffle.
 */
function scattered(tiles: ReadonlyArray<Tile>): Array<Tile> {
    let state = 0x4b1d;
    const next = () => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
        return state / 2 ** 32;
    };
    const result = [...tiles];
    for (let index = result.length - 1; index > 0; index--) {
        const other = Math.floor(next() * (index + 1));
        [result[index], result[other]] = [result[other], result[index]];
    }
    return result;
}

const start = new Date("2026-01-01T00:00:00Z");

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let packDirectory: string;

beforeAll(async () => {
    postgres = await startPostgres();
    packDirectory = await copyFixturePack();
    await writeFile(join(packDirectory, "map.json"), JSON.stringify(MAP));
});

afterAll(async () => {
    await rm(packDirectory, { recursive: true, force: true });
    await postgres?.stop();
});

/** Two servers on one new database, World 1 open; closed when the test ends. */
async function startServers() {
    const databaseUrl = await postgres.createDatabase();
    const servers: Array<FastifyInstance> = [];
    for (let index = 0; index < 2; index++) {
        const app = await createApp({
            databaseUrl,
            contentPackDir: packDirectory,
            authSecret: "test",
            adminToken: "admin",
            maintenanceToken: "maintenance",
            clock: { now: () => start },
        });
        onTestFinished(() => app.close());
        servers.push(app);
    }
    const database = connectForTest(databaseUrl);
    const {
        rows: [world],
    } = await database.execute<{ id: string }>("select id from worlds");

    return { servers, database, transactions: new PgUnitOfWork(database), worldId: world.id };
}

/** Commits a base of its own account on each of `tiles` of the world's map. */
async function seedBases(database: Connection["db"], worldId: string, tiles: ReadonlyArray<Tile>) {
    await database.$client.query(
        `
        with seeds as (
            select gen_random_uuid() as id, x, y, number
            from unnest($2::int[], $3::int[]) with ordinality as tile(x, y, number)
        ), accounts as (
            insert into accounts (id, created_at)
            select id, now() from seeds
        )
        insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
            resources_at, buildings, x, y, version)
        select id, id, $1, $1, 'seed ' || number, '{}', now(), '{}', x, y, 1 from seeds
        `,
        [worldId, tiles.map(({ x }) => x), tiles.map(({ y }) => y)]
    );
    await database.execute("analyze bases");
}

async function occupiedBlocks(database: Connection["db"], worldId: string) {
    const { rows } = await database.execute<Tile>(
        `select x, y from bases where map_world_id = '${worldId}'`
    );
    return rows.map(key);
}

/** Signs up `count` players, each on the server whose turn it is, ten at a time. */
async function signUp(servers: ReadonlyArray<FastifyInstance>, count: number) {
    const players: Array<{ server: FastifyInstance; headers: { authorization: string } }> = [];
    for (let first = 0; first < count; first += 10) {
        const indexes = Array.from({ length: Math.min(10, count - first) }, (_, i) => first + i);
        players.push(
            ...(await Promise.all(
                indexes.map(async (index) => {
                    const server = servers[index % servers.length];
                    return { server, headers: (await createAccount(server)).headers };
                })
            ))
        );
    }

    return players;
}

function found({ server, headers }: { server: FastifyInstance; headers: object }) {
    return server.inject({ method: "POST", url: "/bases", headers });
}

/**
 * Founds as a client does: sends the request again with the same key while the server answers
 * `SERVER_BUSY`, which a server gives when a request waits too long for one of its connections, as
 * 100 requests at once on 10 connections may on a busy machine.
 */
async function foundAsClient(player: { server: FastifyInstance; headers: object }) {
    const headers = { ...player.headers, "idempotency-key": crypto.randomUUID() };
    for (;;) {
        const response = await found({ ...player, headers });
        if (response.statusCode !== 503 || response.json().error !== "SERVER_BUSY") {
            return response;
        }
    }
}

/**
 * Runs the foundings of all `players` at once: every request waits for a unit of work done alone
 * until both servers have connections waiting, and they all start when it ends.
 */
async function foundAtOnce(
    { database, transactions }: Awaited<ReturnType<typeof startServers>>,
    players: Awaited<ReturnType<typeof signUp>>
) {
    const holding = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const alone = transactions.runAlone(async () => {
        holding.resolve();
        await release.promise;
    });
    await holding.promise;
    const responses = Promise.all(players.map(foundAsClient));
    await expect
        .poll(async () => {
            const { rows } = await database.execute<{ count: number }>(`
                select count(*)::int as count from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
            `);
            return rows[0].count;
        }, WAIT)
        .toBeGreaterThanOrEqual(16);
    release.resolve();
    await alone;

    return responses;
}

/**
 * Holds a unit of work that has claimed the blocks of `blocks` and, if asked, committed a base on
 * the first of them, until `end` is called or the test ends.
 */
async function holdClaims(
    transactions: PgUnitOfWork,
    pack: ContentPack,
    worldId: string,
    blocks: ReadonlyArray<Tile>,
    { insertOnFirst = false } = {}
) {
    const claimed = Promise.withResolvers<void>();
    const end = Promise.withResolvers<"commit" | "rollback">();
    const rolledBack = new Error("rolled back on purpose");
    const work = transactions
        .run(async ({ accounts, bases }) => {
            for (const block of blocks) {
                expect(await bases.tryLockBlock(worldId, block)).toBe(true);
            }
            if (insertOnFirst) {
                const id = crypto.randomUUID();
                await accounts.create({ id, createdAt: start });
                await bases.insert(
                    foundBase(
                        pack,
                        { id, accountId: id, homeWorldId: worldId, position: blocks[0] },
                        start
                    )
                );
            }
            claimed.resolve();
            if ((await end.promise) === "rollback") {
                throw rolledBack;
            }
        })
        .catch((error: unknown) => {
            if (error !== rolledBack) {
                throw error;
            }
        });
    onTestFinished(async () => {
        end.resolve("rollback");
        await work;
    });
    await Promise.race([claimed.promise, work]);

    return {
        async end(outcome: "commit" | "rollback") {
            end.resolve(outcome);
            await work;
        },
    };
}

describe("on a busy map", () => {
    it("founds 200 bases at once on two servers with the edge full, each on a block of its own", async () => {
        const world = await startServers();
        await seedBases(world.database, world.worldId, BAND);
        const players = await signUp(world.servers, 200);

        const responses = await foundAtOnce(world, players);

        expect(responses.map(({ statusCode }) => statusCode)).toEqual(Array(200).fill(201));
        const tiles = responses.map((response) => key(response.json<BaseView>().position));
        expect(new Set(tiles).size).toBe(200);
        expect(tiles.every((tile) => INSIDE.map(key).includes(tile))).toBe(true);
        expect(await occupiedBlocks(world.database, world.worldId)).toHaveLength(BAND.length + 200);
    });

    it("gives the last free blocks, wherever they are, to as many foundings at once", async () => {
        const world = await startServers();
        // 60 free blocks left at random, in the band and inside.
        const free = BLOCKS.toSorted(() => Math.random() - 0.5).slice(0, 60);
        const freeKeys = new Set(free.map(key));
        await seedBases(
            world.database,
            world.worldId,
            BLOCKS.filter((block) => !freeKeys.has(key(block)))
        );
        const players = await signUp(world.servers, 61);

        const responses = await foundAtOnce(world, players.slice(0, 60));

        expect(responses.map(({ statusCode }) => statusCode)).toEqual(Array(60).fill(201));
        const tiles = responses.map((response) => key(response.json<BaseView>().position));
        expect(new Set(tiles)).toEqual(freeKeys);
        const late = await found(players[60]);
        expect([late.statusCode, late.json().error]).toEqual([409, "MAP_FULL"]);
        expect(await occupiedBlocks(world.database, world.worldId)).toHaveLength(BLOCKS.length);
    });

    it("finds the one free block of a map in any odd place", async () => {
        const world = await startServers();
        const [player] = await signUp(world.servers, 1);
        // Each corner of the band and of the inside, and the middle.
        const odd = [
            { x: 0, y: 0 },
            { x: 23, y: 23 },
            { x: 1, y: 22 },
            { x: 2, y: 2 },
            { x: 21, y: 21 },
            { x: 21, y: 2 },
            { x: 12, y: 11 },
        ];
        await seedBases(
            world.database,
            world.worldId,
            BLOCKS.filter((block) => key(block) !== key(odd[0]))
        );

        for (const [index, tile] of odd.entries()) {
            // Only this block is free: the founding before took the last one.
            if (index > 0) {
                await world.database.execute(
                    `delete from bases where x = ${tile.x} and y = ${tile.y}`
                );
            }
            const [next] = await signUp(world.servers, 1);
            const founded = await found(next);
            expect(founded.statusCode).toBe(201);
            expect(founded.json<BaseView>().position).toEqual(tile);
        }
        const late = await found(player);
        expect([late.statusCode, late.json().error]).toEqual([409, "MAP_FULL"]);
    });
});

describe("blocks claimed by other foundings", () => {
    it("passes over a claimed block at once, also in the band", async () => {
        const world = await startServers();
        const [player] = await signUp(world.servers, 1);
        // Every block but one is claimed, none taken.
        const free = BAND[37];
        await holdClaims(
            world.transactions,
            loadContentPack(packDirectory),
            world.worldId,
            BLOCKS.filter((block) => key(block) !== key(free))
        );

        const founded = await found(player);

        expect(founded.statusCode).toBe(201);
        expect(founded.json<BaseView>().position).toEqual(free);
    });

    it("waits for the founding that claimed the last free block, and takes it if that one fails", async () => {
        const world = await startServers();
        const [player] = await signUp(world.servers, 1);
        const last = INSIDE[123];
        await seedBases(
            world.database,
            world.worldId,
            BLOCKS.filter((block) => key(block) !== key(last))
        );
        const held = await holdClaims(
            world.transactions,
            loadContentPack(packDirectory),
            world.worldId,
            [last]
        );

        const founding = found(player);
        await expectSessions(world.database, "wait_event_type = 'Lock'", 1);
        await held.end("rollback");
        const founded = await founding;

        expect(founded.statusCode).toBe(201);
        expect(founded.json<BaseView>().position).toEqual(last);
        expect(await occupiedBlocks(world.database, world.worldId)).toHaveLength(BLOCKS.length);
    });

    it("waits for the founding that claimed the last free block, and is refused if it succeeds", async () => {
        const world = await startServers();
        const [player] = await signUp(world.servers, 1);
        const last = BAND[100];
        await seedBases(
            world.database,
            world.worldId,
            BLOCKS.filter((block) => key(block) !== key(last))
        );
        const held = await holdClaims(
            world.transactions,
            loadContentPack(packDirectory),
            world.worldId,
            [last],
            {
                insertOnFirst: true,
            }
        );

        const founding = found(player);
        await expectSessions(world.database, "wait_event_type = 'Lock'", 1);
        await held.end("commit");
        const refused = await founding;

        expect([refused.statusCode, refused.json().error]).toEqual([409, "MAP_FULL"]);
        // Its tries left no base: the map holds the seeded bases and the held one.
        expect(await occupiedBlocks(world.database, world.worldId)).toHaveLength(BLOCKS.length);
        const { rows } = await world.database.execute<{ count: number }>(
            "select count(*)::int as count from bases where name not like 'seed %'"
        );
        expect(rows[0].count).toBe(1);
    });
});

/**
 * Counts the rows of `bases` that the last ordinary unit of work read: in all, and in its lookups
 * of free blocks. A row counts when a seq scan reads it or an index scan returns its entry, so the
 * count doesn't depend on the plan's kind: an index-only scan fetches no row from a page that a
 * vacuum (or autovacuum, after the seeding) has marked all-visible, and would count none.
 */
class CountingUnitOfWork extends PgUnitOfWork {
    rowsRead = 0;
    rowsReadForBlocks = 0;

    override run<T>(work: Work<T>): Promise<T> {
        return super.run(async (repositories) => {
            const db: Connection["db"] = Reflect.get(repositories.accounts, "db");
            // Postgres adds up what a session read, also over earlier transactions.
            const countRows = async () => {
                const { rows } = await db.execute<{ count: number }>(`
                    select (
                        pg_stat_get_xact_tuples_returned('bases'::regclass) + (
                            select coalesce(sum(pg_stat_get_xact_tuples_returned(indexrelid)), 0)
                            from pg_index where indrelid = 'bases'::regclass
                        )
                    )::int as count
                `);
                return rows[0]?.count ?? 0;
            };
            const { bases } = repositories;
            const freeBlocks = bases.freeBlocks.bind(bases);
            this.rowsReadForBlocks = 0;
            bases.freeBlocks = async (...lookup) => {
                const before = await countRows();
                const free = await freeBlocks(...lookup);
                this.rowsReadForBlocks += (await countRows()) - before;
                return free;
            };
            const before = await countRows();
            const result = await work(repositories);
            this.rowsRead = (await countRows()) - before;
            return result;
        });
    }
}

describe("what a founding reads", () => {
    /** 400 × 400 blocks: 3,184 in the band, 156,816 inside. */
    const bigMap = { ...MAP, width: 400, height: 400 };
    const bigPack: ContentPack = {
        ...loadContentPack(join(import.meta.dirname, "../../../content/fixture")),
        map: bigMap,
    };
    const bigBand = ({ x, y }: Tile) =>
        Math.min(x, y, bigMap.width - 1 - x, bigMap.height - 1 - y) < EDGE_BAND;
    const blocks = (count: number) => {
        // The band first, then the inside, each taken at scattered blocks, as foundings leave a
        // map. Taken in rows, they would line up with the order of some base ids (a small step,
        // or one near half the band): such a founding passes many taken blocks before a free one,
        // and about 1 run in 75 failed.
        const all = Array.from({ length: bigMap.width * bigMap.height }, (_, index) => ({
            x: index % bigMap.width,
            y: Math.floor(index / bigMap.width),
        }));
        return [
            ...scattered(all.filter(bigBand)),
            ...scattered(all.filter((tile) => !bigBand(tile))),
        ].slice(0, count);
    };

    async function foundingAmong(bases: number) {
        const databaseUrl = await postgres.createDatabase();
        const database = connectForTest(databaseUrl);
        await runMigrations(database);
        await openFirstWorld(database, start);
        const {
            rows: [world],
        } = await database.execute<{ id: string }>("select id from worlds");
        await seedBases(database, world.id, blocks(bases));
        const transactions = new CountingUnitOfWork(database);
        const unitOfWork: UnitOfWork = transactions;
        const app = withActionKeys(
            buildApi(
                createServices({
                    pack: bigPack,
                    packIdentity: unbootedPack,
                    clock: { now: () => start },
                    unitOfWork,
                    domainEvents: new DomainEventBus(() => {}),
                    auth: TEST_AUTH,
                }),
                TEST_API
            )
        );
        onTestFinished(() => app.close());
        const { headers } = await createAccount(app);

        const founded = await app.inject({ method: "POST", url: "/bases", headers });

        expect(founded.statusCode).toBe(201);
        const { rowsRead, rowsReadForBlocks } = transactions;
        return { rowsRead, rowsReadForBlocks, position: founded.json<BaseView>().position };
    }

    it("reads no more choosing a block among 100,000 bases than among 10,000, and few among 1,000", async () => {
        const few = await foundingAmong(1_000);
        const many = await foundingAmong(10_000);
        const most = await foundingAmong(100_000);

        // With room in the band, one lookup of 16 blocks.
        expect(few.rowsReadForBlocks).toBeLessThanOrEqual(16);
        // A full band is read once, block by block: 3,184 rows, then a few inside.
        for (const { rowsReadForBlocks } of [many, most]) {
            expect(rowsReadForBlocks).toBeGreaterThanOrEqual(3_184);
            expect(rowsReadForBlocks).toBeLessThan(3_184 + 64);
        }
        // Nor does anything else the founding reads grow: the name lookup uses its index on a
        // map this full (with fewer bases, Postgres may read them all instead).
        expect(most.rowsRead).toBeLessThan(3_184 + 64);
        expect(bigBand(few.position)).toBe(true);
        expect([many, most].map(({ position }) => bigBand(position))).toEqual([false, false]);
    });
});
