import * as nodeCrypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DomainEventBus,
    type BaseFounded,
    type BaseView,
    type MapView,
} from "@4x-engine/application";
import {
    CommonErrors,
    foundBase,
    foundingBlocks,
    placeBase,
    type Base,
    type Tile,
    type NotingUnitOfWork,
} from "@4x-engine/core";
import {
    connect,
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    schema,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { unbootedPack } from "./content-packs.js";
import { TEST_AUTH, withActionKeys, TEST_API } from "./test-app.js";
import { startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

vi.mock("node:crypto", async (importOriginal) => {
    const original = await importOriginal<typeof nodeCrypto>();
    return { ...original, randomUUID: vi.fn(original.randomUUID) };
});

type PlayerHeaders = { authorization: string };

const pack = loadContentPack(fileURLToPath(new URL("../../../content/fixture", import.meta.url)));
const clock = { now: () => new Date("2026-01-01T00:00:00Z") };
const COLLIDING_IDS = [
    "00000000-0000-4000-8000-000000000019",
    // Another first eight characters, so that the two don't also want the same fallback name.
    "0000001c-0000-4000-8000-000000000046",
] as const;

let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;
let app: FastifyInstance;
/** The same server, with a pack that bans names containing 69. */
let banning69: FastifyInstance;
/** A server whose name limit cuts both fallback names before their last character. */
let shortNames: FastifyInstance;
let beforeInsert: (base: Base) => Promise<void>;
let beforeTryLock: (block: Tile) => Promise<void>;
/** What the servers published as `base.founded`. */
let founded: Array<BaseFounded>;
const bus = new DomainEventBus(() => {});
bus.listen("base.founded", ({ payload }) => void founded.push(payload));

beforeAll(async () => {
    postgres = await startPostgres();
    database = connect(await postgres.createDatabase());
    await runMigrations(database.db);
    await openFirstWorld(database.db, clock.now());
    transactions = new PgUnitOfWork(database.db);
    const unitOfWork: NotingUnitOfWork = {
        run: (work) =>
            transactions.run((repositories) => {
                const insert = repositories.bases.insert.bind(repositories.bases);
                repositories.bases.insert = async (base) => {
                    await beforeInsert(base);
                    await insert(base);
                };
                const tryLockBlock = repositories.bases.tryLockBlock.bind(repositories.bases);
                repositories.bases.tryLockBlock = async (mapWorldId, block) => {
                    await beforeTryLock(block);
                    return tryLockBlock(mapWorldId, block);
                };
                return work(repositories);
            }),
        runNoting: (work, note) => transactions.runNoting(work, note),
        runWithoutWorkLock: (work) => transactions.runWithoutWorkLock(work),
        runLong: (work) => transactions.runLong(work),
        runAlone: (work) => transactions.runAlone(work),
        tryAlone: (work) => transactions.tryAlone(work),
    };
    const serve = (profile: typeof pack.profile) =>
        withActionKeys(
            buildApi(
                createServices({
                    pack: { ...pack, profile },
                    packIdentity: unbootedPack,
                    clock,
                    random: cryptoRandom,
                    unitOfWork,
                    domainEvents: bus,
                    auth: TEST_AUTH,
                }),
                TEST_API
            )
        );
    app = serve(pack.profile);
    banning69 = serve({ ...pack.profile, bannedNamePatterns: [/69/iu] });
    shortNames = serve({ ...pack.profile, nameMaxLength: 13 });
}, 120_000);

beforeEach(async () => {
    await database.db.delete(schema.bases);
    await database.db.delete(schema.accounts);
    vi.mocked(nodeCrypto.randomUUID).mockReset();
    beforeInsert = async () => {};
    beforeTryLock = async () => {};
    founded = [];
});

afterAll(async () => {
    await app?.close();
    await banning69?.close();
    await shortNames?.close();
    await database?.close();
    await postgres?.stop();
});

async function signUp(server = app): Promise<PlayerHeaders> {
    return (await createAccount(server)).headers;
}

/** Founding's next base gets `id`, and so the fallback name of its first eight characters. */
function nextBaseId(id: string) {
    vi.mocked(nodeCrypto.randomUUID).mockReturnValueOnce(id);
}

function found(headers: PlayerHeaders, server = app) {
    return server.inject({ method: "POST", url: "/bases", headers });
}

async function basesOnMap(headers: PlayerHeaders) {
    const worldId = await transactions.run(async ({ worlds }) => (await worlds.getNewest()).id);
    const response = await app.inject({ method: "GET", url: `/map?worldId=${worldId}`, headers });
    expect(response.statusCode).toBe(200);
    return response.json<MapView>().bases;
}

/**
 * Both transactions choose a block before either is allowed to write, and both want the same
 * block first.
 */
async function raceFoundings(first: PlayerHeaders, second: PlayerHeaders) {
    const attempts: Array<Base> = [];
    const ready = Promise.withResolvers<void>();
    beforeInsert = async (base) => {
        attempts.push(base);
        if (attempts.length === 2) {
            ready.resolve();
        }
        await ready.promise;
    };
    vi.mocked(nodeCrypto.randomUUID)
        .mockReturnValueOnce(COLLIDING_IDS[0])
        .mockReturnValueOnce(COLLIDING_IDS[1]);
    const responses = await Promise.all([found(first), found(second)]);
    const [wanted, alsoWanted] = COLLIDING_IDS.map((id) => [...foundingBlocks(pack, id)[0]][0]);
    expect(wanted).toEqual(alsoWanted);
    // The block the other founding has claimed is passed over, so neither loses its block.
    expect(attempts).toHaveLength(2);
    expect(attempts.map(({ position }) => position)).toContainEqual(wanted);
    return responses;
}

/** Commits bases with `names`, each of its own account. */
function takeNames(names: ReadonlyArray<string>) {
    return transactions.run(async ({ accounts, bases, worlds }) => {
        const homeWorldId = (await worlds.getNewest()).id;
        const occupied = await bases.positions(homeWorldId);
        for (const name of names) {
            const id = crypto.randomUUID();
            const accountId = crypto.randomUUID();
            await accounts.create({ id: accountId, createdAt: clock.now() });
            const base = foundBase(
                pack,
                { id, accountId, homeWorldId, name },
                clock.now(),
                occupied
            );
            occupied.push(base.position);
            await bases.insert(base);
        }
    });
}

/** Waits until `count` connections wait for a lock. */
async function expectLockWaiters(count: number) {
    await expect
        .poll(async () => {
            const {
                rows: [row],
            } = await database.db.execute<{ count: number }>(`
                select count(*)::int as count from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
            `);
            return row.count;
        }, WAIT)
        .toBe(count);
}

/** Commits a rival on the proposed block, or with the proposed name on a different block. */
function claimBeforeInsert(base: Base, take: "block" | "name") {
    return transactions.run(async ({ accounts, bases }) => {
        const id = crypto.randomUUID();
        const accountId = crypto.randomUUID();
        const name = take === "name" ? base.profile.name : `rival-${id}`;
        const position =
            take === "block"
                ? base.position
                : placeBase(pack, id, [...(await bases.positions(base.mapWorldId)), base.position]);
        await accounts.create({ id: accountId, createdAt: clock.now() });
        await bases.insert({
            ...base,
            id,
            accountId,
            position,
            profile: { ...base.profile, name },
        });
    });
}

it("founds both bases on different blocks when they first pick the same block", async () => {
    const [first, second] = await Promise.all([signUp(), signUp()]);
    const responses = await raceFoundings(first, second);

    expect(responses.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    const [left, right] = responses.map((response) => response.json<BaseView>());
    expect([left.id, right.id]).toEqual(expect.arrayContaining(COLLIDING_IDS));
    expect(left.position).not.toEqual(right.position);
    expect(await basesOnMap(first)).toHaveLength(2);
});

it("passes over a block taken after its lookup, without losing the block", async () => {
    const player = await signUp();
    const [id] = COLLIDING_IDS;
    const [wanted] = foundingBlocks(pack, id)[0];
    // A rival claims and takes the block the founding wants first, and commits once the founding
    // has found the block free and is about to claim it.
    const claimed = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const rival = transactions.run(async ({ accounts, bases, worlds }) => {
        const homeWorldId = (await worlds.getNewest()).id;
        const rivalId = crypto.randomUUID();
        expect(await bases.tryLockBlock(homeWorldId, wanted)).toBe(true);
        await accounts.create({ id: rivalId, createdAt: clock.now() });
        await bases.insert(
            foundBase(
                pack,
                { id: rivalId, accountId: rivalId, homeWorldId, position: wanted },
                clock.now()
            )
        );
        claimed.resolve();
        await commit.promise;
    });
    await claimed.promise;
    beforeTryLock = async (block) => {
        if (block.x === wanted.x && block.y === wanted.y) {
            commit.resolve();
            await rival;
        }
    };
    const attempts: Array<Base> = [];
    beforeInsert = async (base) => {
        attempts.push(base);
    };
    vi.mocked(nodeCrypto.randomUUID).mockReturnValueOnce(id);

    const response = await found(player);

    expect(response.statusCode).toBe(201);
    expect(response.json<BaseView>().position).not.toEqual(wanted);
    expect(attempts).toHaveLength(1);
});

it("keeps the one-base limit when two foundings for the same account race", async () => {
    const player = await signUp();
    const responses = await raceFoundings(player, player);

    expect(responses.map(({ statusCode }) => statusCode)).toEqual(
        expect.arrayContaining([201, 409])
    );
    expect(responses.find(({ statusCode }) => statusCode === 409)?.json().error).toBe(
        "BASE_LIMIT_REACHED"
    );
    expect(await basesOnMap(player)).toHaveLength(1);
});

it("returns CONFLICT after ten lost blocks even across a name retry, leaving no base behind", async () => {
    const player = await signUp();
    const attempts: Array<Base> = [];
    beforeInsert = async (base) => {
        attempts.push(base);
        await claimBeforeInsert(base, attempts.length === 6 ? "name" : "block");
    };

    const response = await found(player);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
        error: "CONFLICT",
        message: "another base took this tile; try again",
    });
    expect(attempts).toHaveLength(11);
    const map = await basesOnMap(player);
    expect(map).toHaveLength(11);
    expect(map.map(({ id }) => id)).not.toContain(attempts[0].id);
});

it("keeps the chosen name across lost blocks before and after a name collision", async () => {
    const player = await signUp();
    const attempts: Array<Base> = [];
    beforeInsert = async (base) => {
        attempts.push(base);
        if (attempts.length < 4) {
            await claimBeforeInsert(base, attempts.length === 2 ? "name" : "block");
        }
    };

    const response = await found(player);

    expect(response.statusCode).toBe(201);
    const { id, position } = response.json<BaseView>();
    const fallback = `Base-${id.slice(0, 8)}`;
    expect(attempts.map((base) => base.id)).toEqual([id, id, id, id]);
    expect(attempts.map((base) => base.profile.name)).toEqual([
        fallback,
        fallback,
        `${fallback} 2`,
        `${fallback} 2`,
    ]);
    expect(await basesOnMap(player)).toContainEqual(
        expect.objectContaining({
            id,
            ...position,
            profile: expect.objectContaining({ name: `${fallback} 2` }),
        })
    );
});

it("publishes base.founded once, also after lost blocks and for a repeat", async () => {
    const player = await signUp();
    let attempts = 0;
    beforeInsert = async (base) => {
        attempts += 1;
        if (attempts < 3) {
            await claimBeforeInsert(base, "block");
        }
    };
    const headers = { ...player, "idempotency-key": crypto.randomUUID() };

    const response = await found(headers);
    const { id, mapWorldId } = response.json<BaseView>();
    const event = { baseId: id, homeWorldId: mapWorldId, at: clock.now() };
    expect(attempts).toBe(3);
    expect(founded).toEqual([event]);

    expect((await found(headers)).json<BaseView>().id).toBe(id);
    expect((await found(player)).json().error).toBe("BASE_LIMIT_REACHED");
    expect(founded).toEqual([event]);
});

it("gives two foundings whose fallback names clash at once different names", async () => {
    const first = await signUp();
    const second = await signUp();
    nextBaseId("00000000-0000-4000-8000-000000000001");
    nextBaseId("00000000-0000-4000-8000-000000000002");
    const attempts: Array<string> = [];
    beforeInsert = async (base) => {
        attempts.push(base.profile.name);
        if (attempts.length === 1) {
            // Both want the same fallback name. The other picks after this one commits.
            await expectLockWaiters(1);
        }
    };

    const responses = await Promise.all([found(first), found(second)]);

    expect(responses.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    expect(attempts).toEqual(["Base-00000000", "Base-00000000 2"]);
    const names = (await basesOnMap(first)).map(({ profile }) => profile.name);
    expect(names.toSorted()).toEqual(["Base-00000000", "Base-00000000 2"]);
});

it("retries when different fallback names are cut to the same numbered name", async () => {
    const wanted = ["Base-abcdefab", "Base-abcdefac"];
    await takeNames(wanted);
    const players = await Promise.all([signUp(), signUp()]);
    nextBaseId("abcdefab-0000-4000-8000-000000000001");
    nextBaseId("abcdefac-0000-4000-8000-000000000002");
    // The 13-character limit cuts both names before the differing character at 2.
    const attempts: Array<string> = [];
    const ready = Promise.withResolvers<void>();
    beforeInsert = async (base) => {
        attempts.push(base.profile.name);
        if (attempts.length === 2) {
            ready.resolve();
        }
        await ready.promise;
    };

    const responses = await Promise.all(players.map((player) => found(player, shortNames)));

    expect(responses.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    expect(attempts).toEqual(["Base-abcdef 2", "Base-abcdef 2", "Base-abcdef 3"]);
});

it("compares the fallback name with taken names as the database does", async () => {
    await takeNames(["  BASE-00000000 "]);
    const player = await signUp();
    nextBaseId("00000000-0000-4000-8000-000000000001");

    const response = await found(player);

    expect(response.statusCode).toBe(201);
    const names = (await basesOnMap(player)).map(({ profile }) => profile.name);
    expect(names.toSorted()).toEqual(["  BASE-00000000 ", "Base-00000000 2"]);
});

it("skips a clash number whose names a rename would refuse, and tries only the free name", async () => {
    const name = "Base-00000000";
    const taken = [name, ...Array.from({ length: 67 }, (_, index) => `${name} ${index + 2}`)];
    await takeNames([...taken, `${name} 70`]);
    const player = await signUp(banning69);
    nextBaseId("00000000-0000-4000-8000-000000000001");
    const attempts: Array<string> = [];
    beforeInsert = async (base) => {
        attempts.push(base.profile.name);
    };

    const response = await found(player, banning69);

    expect(response.statusCode).toBe(201);
    expect(attempts).toEqual([`${name} 71`]);
});

it("does not retry an unrelated CONFLICT", async () => {
    const player = await signUp();
    const rejectInsert = vi.fn(async () => {
        throw CommonErrors.CONFLICT("unrelated conflict");
    });
    beforeInsert = rejectInsert;

    const response = await found(player);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "CONFLICT", message: "unrelated conflict" });
    expect(rejectInsert).toHaveBeenCalledTimes(1);
    expect(await basesOnMap(player)).toEqual([]);
});
