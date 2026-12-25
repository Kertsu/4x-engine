import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import type {
    AlliancePowerEntryView,
    BasePowerEntryView,
    PowerLeaderboardView,
} from "@4x-engine/application";
import { addSeconds } from "@4x-engine/core";
import { connect, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const START = new Date("2026-01-01T00:00:00.123Z");
const PAGE_SIZE = 50;
const OPERATOR = { authorization: "Bearer admin", "x-admin-actor": "operator" };

let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let database: Connection | undefined;
let app: FastifyInstance;
let now = START;
/** The world of the running test: each has one of its own, so it ranks only its own bases. */
let worldId: string;
let worldNumber = 1;
/** How many bases insertBases has written. */
let inserted = 0;

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    const directory = await createPack({
        resources: [{ id: "supply", starting: 0, defaultStorage: 100 }],
        buildings: [{ id: "hall", startingLevel: 1, levels: [{ buildSeconds: 0, power: 10 }] }],
        units: [{ id: "guard", trainSeconds: 10, trainedIn: "hall", power: 5 }],
        base: { allianceTag: { minLength: 2, maxLength: 5 } },
        profile: { avatars: [{ id: "basic", default: true }] },
    });
    try {
        app = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            adminToken: "admin",
            maintenanceToken: "maintenance",
            accountDeletionGraceDays: 0,
            clock: { now: () => now },
        });
    } finally {
        await rm(directory, { force: true, recursive: true });
    }
    database = connect(databaseUrl);
});

afterAll(async () => {
    await app?.close();
    await database?.close();
    await postgres?.stop();
});

beforeEach(async () => {
    now = START;
    worldId = await openWorld();
});

async function openWorld() {
    worldNumber += 1;
    const id = randomUUID();
    await database!.db
        .insert(schema.worlds)
        .values({ id, number: worldNumber, name: `World ${worldNumber}`, openedAt: START });
    return id;
}

const query = (text: string, values: Array<unknown> = []) =>
    database!.db.$client.query(text, values);

type Page = PowerLeaderboardView<BasePowerEntryView>;
type AlliancePage = PowerLeaderboardView<AlliancePowerEntryView>;

/** A player with a base in the test's world, of `power` when given. */
async function foundPlayer(power?: number) {
    const { accountId, headers } = await createAccount(app);
    const founded = await app.inject({
        method: "POST",
        url: "/bases",
        headers,
        payload: { worldId },
    });
    expect(founded.statusCode, founded.body).toBe(201);
    const { id } = founded.json<{ id: string }>();
    if (power !== undefined) {
        await setPower(id, power);
    }

    const read = (parameters: Record<string, string> = {}, baseId = id) =>
        app.inject({
            url: `/bases/${baseId}/leaderboards/power`,
            headers,
            query: parameters,
        });
    const page = async (parameters: Record<string, string> = {}) => {
        const answer = await read(parameters);
        expect(answer.statusCode, answer.body).toBe(200);
        return answer.json<Page>();
    };

    const alliances = async (parameters: Record<string, string> = {}) => {
        const answer = await read({ ...parameters, scope: "alliance" });
        expect(answer.statusCode, answer.body).toBe(200);
        return answer.json<AlliancePage>();
    };

    return {
        id,
        accountId,
        headers,
        read,
        page,
        alliances,
        /** Every page of the alliances. */
        async alliancePages() {
            const pages = [await alliances()];
            for (let next = pages[0].next; next; next = pages.at(-1)!.next) {
                pages.push(await alliances({ after: next }));
            }
            return pages;
        },
        async post(path: string, payload: object = {}) {
            const answer = await app.inject({
                method: "POST",
                url: `/bases/${id}/alliance${path}`,
                headers,
                payload,
            });
            expect(answer.statusCode, answer.body).toBeLessThan(300);
            return answer.body === "" ? null : answer.json();
        },
        /** Every page, from the first to the one without a `next`. */
        async pages(parameters: Record<string, string> = {}) {
            const pages = [await page(parameters)];
            for (let next = pages[0].next; next; next = pages.at(-1)!.next) {
                pages.push(await page({ ...parameters, after: next }));
            }
            return pages;
        },
    };
}

/** Stores this power for a base, as a save would. */
const setPower = (baseId: string, power: number, asOf: Date | null = START) =>
    query("update bases set power = $1, power_as_of = $2 where id = $3", [power, asOf, baseId]);

type BaseSeed = { id?: string; power: number; asOf?: Date | null; mapWorldId?: string };

/** Writes bases straight into the test's world, and returns their ids. */
async function insertBases(seeds: Array<BaseSeed>): Promise<Array<string>> {
    const rows = seeds.map((seed) => ({ ...seed, id: seed.id ?? randomUUID() }));
    await database!.db
        .insert(schema.accounts)
        .values(rows.map(({ id }) => ({ id, createdAt: START })));
    await database!.db.insert(schema.bases).values(
        rows.map(({ id, power, asOf = START, mapWorldId = worldId }, index) => ({
            id,
            accountId: id,
            homeWorldId: worldId,
            mapWorldId,
            name: `Base ${id}`,
            resources: {},
            resourcesAt: START,
            buildings: {},
            // Where no founding looks, and nobody else of the test is.
            x: -1 - inserted - index,
            y: -1 - worldNumber,
            version: 1,
            power,
            powerAsOf: asOf,
        }))
    );
    inserted += rows.length;
    return rows.map(({ id }) => id);
}

type AllianceSeed = { id?: string; powers: Array<number>; createdAt?: Date };

/** Writes alliances of members with these powers into the test's world, and returns their ids. */
async function insertAlliances(seeds: Array<AllianceSeed>): Promise<Array<string>> {
    const rows = seeds.map((seed) => ({ ...seed, id: seed.id ?? randomUUID() }));
    const memberIds = await insertBases(
        rows.flatMap(({ powers }) => powers.map((power) => ({ power })))
    );
    let taken = 0;
    const alliances = rows.map((row) => {
        const members = memberIds.slice(taken, taken + row.powers.length);
        taken += members.length;
        return { ...row, members };
    });
    await database!.db.insert(schema.alliances).values(
        alliances.map(({ id, members, createdAt = START }, index) => ({
            id,
            worldId,
            name: `Alliance ${index}`,
            leaderBaseId: members[0],
            memberCount: members.length,
            createdAt,
        }))
    );
    await database!.db
        .insert(schema.allianceMemberships)
        .values(
            alliances.flatMap(({ id, members }) =>
                members.map((baseId) => ({ baseId, allianceId: id, joinedAt: START }))
            )
        );
    return rows.map(({ id }) => id);
}

/** An id that sorts by `index`. */
const orderedId = (index: number) =>
    `00000000-0000-4000-8000-${worldNumber.toString(16).padStart(4, "0")}${index.toString(16).padStart(8, "0")}`;

/** The same numbers from 0 up to 1 for the same seed (mulberry32). */
function seeded(seed: number): () => number {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
    };
}

/** Each item once, in an order of `random`'s. */
const shuffled = <Item>(items: ReadonlyArray<Item>, random: () => number): Array<Item> =>
    items
        .map((item) => ({ item, at: random() }))
        .toSorted((one, other) => one.at - other.at)
        .map(({ item }) => item);

/** A base's whole entry, with a profile nobody has changed. */
const entry = (rank: number, baseId: string, power: number, allianceTag: string | null) => ({
    rank,
    baseId,
    power,
    profile: {
        baseId,
        name: expect.stringMatching(/^Base-/),
        avatar: "basic",
        frame: null,
        motto: null,
        allianceTag,
        power,
    },
});

/** The sum of the powers in thousandths, exact however large it is. */
const thousandths = (powers: ReadonlyArray<number>): bigint =>
    powers.reduce(
        (sum, power) =>
            sum + BigInt(Math.trunc(power)) * 1000n + BigInt(Math.round((power % 1) * 1000)),
        0n
    );

const idsOf = (pages: ReadonlyArray<Page>) =>
    pages.flatMap(({ entries }) => entries.map(({ baseId }) => baseId));

describe("the bases of a world", () => {
    it("are ranked by power, with the profile everyone sees and the caller's own entry", async () => {
        const strong = await foundPlayer(20.5);
        const weak = await foundPlayer();
        const founded = await app.inject({
            method: "POST",
            url: `/bases/${strong.id}/alliance`,
            headers: strong.headers,
            payload: { name: "Night Wolves", tag: "WLF" },
        });
        expect(founded.statusCode, founded.body).toBe(201);
        const first = entry(1, strong.id, 20.5, "WLF");
        const second = entry(2, weak.id, 10, null);
        expect(await strong.page({ scope: "base" })).toEqual({
            entries: [first, second],
            next: null,
            me: first,
        });
        // Bases are what it ranks when nothing is asked for.
        expect(await weak.page()).toEqual({ entries: [first, second], next: null, me: second });
    });

    it("with the same power go by the earlier last save, then by id, those with none since power exists last", async () => {
        const [old, late, lower, higher, unknownLower, unknownHigher] = [6, 1, 3, 4, 2, 5].map(
            orderedId
        );
        await insertBases([
            { id: unknownHigher, power: 5, asOf: null },
            { id: higher, power: 5, asOf: addSeconds(START, 5) },
            { id: late, power: 5, asOf: addSeconds(START, 9) },
            { id: unknownLower, power: 5, asOf: null },
            { id: old, power: 5, asOf: START },
            { id: lower, power: 5, asOf: addSeconds(START, 5) },
        ]);
        const player = await foundPlayer(4.999);

        const { entries } = await player.page();

        expect(entries.map(({ baseId }) => baseId)).toEqual([
            old,
            lower,
            higher,
            late,
            unknownLower,
            unknownHigher,
            player.id,
        ]);
        expect(entries.map(({ rank }) => rank)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });

    it("are those at home there: one away counts, a visitor and another world's don't", async () => {
        const elsewhere = await openWorld();
        const home = worldId;
        const [away] = await insertBases([{ power: 30, mapWorldId: elsewhere }]);
        const player = await foundPlayer(20);
        worldId = elsewhere;
        const [visitor] = await insertBases([{ power: 40, mapWorldId: home }]);
        const stranger = await foundPlayer(50);

        expect(idsOf([await player.page()])).toEqual([away, player.id]);
        expect(idsOf([await stranger.page()])).toEqual([stranger.id, visitor]);
    });

    it("stay when their account is banned or deleted", async () => {
        const banned = await foundPlayer(30);
        const deleted = await foundPlayer(20);
        const player = await foundPlayer(15);
        const ban = await app.inject({
            method: "POST",
            url: `/admin/accounts/${banned.accountId}/ban`,
            headers: OPERATOR,
            payload: { until: null, reasonCode: "cheating" },
        });
        expect(ban.statusCode, ban.body).toBe(201);
        const asked = await app.inject({
            method: "POST",
            url: "/accounts/me/deletion",
            headers: deleted.headers,
        });
        expect(asked.statusCode, asked.body).toBe(201);
        now = addSeconds(now, 60);
        const pruned = await app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
        expect(pruned.json(), pruned.body).toMatchObject({ deletedAccounts: 1 });
        // Carrying the deletion out saved the base, and so worked its power out anew.
        await setPower(deleted.id, 20);

        const { entries } = await player.page();

        expect(entries.map(({ baseId }) => baseId)).toEqual([banned.id, deleted.id, player.id]);
    });
});

describe("pages", () => {
    it("hold 50, go on with the ranks, and each has the caller's own entry", async () => {
        const ids = await insertBases(
            Array.from({ length: 2 * PAGE_SIZE }, (_, index) => ({ power: 1000 - index }))
        );
        const player = await foundPlayer(1);

        const pages = await player.pages();

        expect(pages.map(({ entries }) => entries.length)).toEqual([PAGE_SIZE, PAGE_SIZE, 1]);
        expect(idsOf(pages)).toEqual([...ids, player.id]);
        expect(pages.flatMap(({ entries }) => entries.map(({ rank }) => rank))).toEqual(
            Array.from({ length: 101 }, (_, index) => index + 1)
        );
        for (const { me } of pages) {
            expect(me).toMatchObject({ rank: 101, baseId: player.id, power: 1 });
        }
    });

    it("end with a full one when nothing follows it", async () => {
        const player = await foundPlayer(1);
        await insertBases(Array.from({ length: PAGE_SIZE - 1 }, () => ({ power: 2 })));

        const { entries, next } = await player.page();

        expect(entries).toHaveLength(PAGE_SIZE);
        expect(next).toBeNull();
    });

    it("name a place, so they go on when the base there has moved, and ranks are as of each read", async () => {
        const ids = await insertBases(
            Array.from({ length: PAGE_SIZE + 5 }, (_, index) => ({ power: 100 - index }))
        );
        const player = await foundPlayer(1);
        const first = await player.page();
        // The last of the page falls to the end, and is seen again; one that follows rises to the
        // front, and isn't seen until the list is read anew.
        await setPower(ids[PAGE_SIZE - 1], 0.5);
        await setPower(ids[PAGE_SIZE], 1000);

        const second = await player.page({ after: first.next! });

        expect(idsOf([second])).toEqual([
            ...ids.slice(PAGE_SIZE + 1),
            player.id,
            ids[PAGE_SIZE - 1],
        ]);
        expect(second.entries.map(({ rank }) => rank)).toEqual([51, 52, 53, 54, 55, 56]);
        expect(second.me).toMatchObject({ rank: 55 });
    });

    it("give every base once and in order, whatever is the same between them", async () => {
        const seed = Math.trunc(Math.random() * 2 ** 32);
        const random = seeded(seed);
        const pick = <Item>(items: ReadonlyArray<Item>) =>
            items[Math.trunc(random() * items.length)];
        const player = await foundPlayer();
        const powers = [
            0,
            0.001,
            0.1,
            0.3,
            7,
            Number.MAX_SAFE_INTEGER - 1,
            Number.MAX_SAFE_INTEGER,
        ];
        const times = [null, START, addSeconds(START, 0.001), addSeconds(START, 1)];
        const seeds = shuffled(
            Array.from({ length: 230 }, (_, index) => ({
                id: orderedId(index),
                power: pick(powers),
                asOf: pick(times),
            })),
            random
        );
        await insertBases(seeds);
        const own = { id: player.id, power: pick(powers), asOf: pick(times) };
        await setPower(own.id, own.power, own.asOf);
        const expected = [...seeds, own].toSorted(
            (one, other) =>
                other.power - one.power ||
                (one.asOf?.getTime() ?? Infinity) - (other.asOf?.getTime() ?? Infinity) ||
                (one.id < other.id ? -1 : 1)
        );

        const pages = await player.pages();

        const entries = pages.flatMap((page) => page.entries);
        expect(
            entries.map(({ rank, baseId, power }) => ({ rank, baseId, power })),
            `seed ${seed}`
        ).toEqual(expected.map(({ id, power }, index) => ({ rank: index + 1, baseId: id, power })));
        for (const { me } of pages) {
            expect(me, `seed ${seed}`).toEqual(entries.find(({ baseId }) => baseId === own.id));
        }
    });
});

describe("the alliances of a world", () => {
    it("are ranked by the sum of their members' power now, with the caller's own", async () => {
        const [leader, member, leaver, other] = [
            await foundPlayer(),
            await foundPlayer(),
            await foundPlayer(),
            await foundPlayer(),
        ];
        const { id } = await leader.post("", { name: "Night Wolves", tag: "WLF" });
        for (const joining of [member, leaver]) {
            await joining.post("/request", { allianceId: id });
            await leader.post("/approve", { baseId: joining.id });
        }
        await leaver.post("/leave");
        const rival = await other.post("", { name: "Rivals", tag: "RVL" });
        await setPower(leader.id, 0.1);
        await setPower(member.id, 0.2);
        await setPower(leaver.id, 1000);
        await setPower(other.id, 0.25);
        const home = worldId;
        worldId = await openWorld();
        await insertAlliances([{ powers: [5000] }]);
        worldId = home;

        const wolves = {
            rank: 1,
            allianceId: id,
            name: "Night Wolves",
            tag: "WLF",
            power: 0.3,
            memberCount: 2,
        };
        const rivals = {
            rank: 2,
            allianceId: rival.id,
            name: "Rivals",
            tag: "RVL",
            power: 0.25,
            memberCount: 1,
        };
        const entries = [wolves, rivals];
        expect(await member.alliances()).toEqual({ entries, next: null, me: wolves });
        expect(await other.alliances()).toEqual({ entries, next: null, me: rivals });
        expect(await leaver.alliances()).toEqual({ entries, next: null, me: null });
    });

    it("with the same power go by age, then by id, and one without power is listed", async () => {
        const [old, young, lower, higher, none] = [5, 1, 2, 3, 4].map(orderedId);
        await insertAlliances([
            { id: none, powers: [0] },
            { id: young, powers: [3], createdAt: addSeconds(START, 9) },
            { id: higher, powers: [2, 1], createdAt: addSeconds(START, 5) },
            { id: old, powers: [1, 1, 1] },
            { id: lower, powers: [3], createdAt: addSeconds(START, 5) },
        ]);
        const player = await foundPlayer();

        const { entries, me } = await player.alliances();

        expect(entries.map(({ allianceId }) => allianceId)).toEqual([
            old,
            lower,
            higher,
            young,
            none,
        ]);
        expect(entries.map(({ rank }) => rank)).toEqual([1, 2, 3, 4, 5]);
        expect(me).toBeNull();
    });

    it("come in pages, each once and in order, with the caller's own on every page", async () => {
        const seed = Math.trunc(Math.random() * 2 ** 32);
        const random = seeded(seed);
        const player = await foundPlayer(10);
        const { id: ownId } = await player.post("", { name: "Own", tag: "OWN" });
        // Sums that a number can't tell apart, and many that are the same.
        const powers = [[0], [0.1, 0.2], [0.3], [10], [7, 3]].concat(
            [1, 2, 3].map((last) => [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, last])
        );
        const seeds = shuffled(
            Array.from({ length: 120 }, (_, index) => ({
                id: orderedId(index),
                // More than a page of the largest sum, so that the first cursor is one of these.
                powers:
                    index <= PAGE_SIZE
                        ? powers.at(-1)!
                        : powers[Math.trunc(random() * powers.length)],
                createdAt: addSeconds(START, Math.trunc(random() * 3)),
            })),
            random
        );
        await insertAlliances(seeds);
        const expected = [...seeds, { id: ownId, powers: [10], createdAt: START }].toSorted(
            (one, other) =>
                Number(thousandths(other.powers) - thousandths(one.powers)) ||
                one.createdAt.getTime() - other.createdAt.getTime() ||
                (one.id < other.id ? -1 : 1)
        );

        const pages = await player.alliancePages();

        expect(pages.map(({ entries }) => entries.length)).toEqual([PAGE_SIZE, PAGE_SIZE, 21]);
        const entries = pages.flatMap((page) => page.entries);
        expect(
            entries.map(({ rank, allianceId }) => ({ rank, allianceId })),
            `seed ${seed}`
        ).toEqual(expected.map(({ id }, index) => ({ rank: index + 1, allianceId: id })));
        for (const { me } of pages) {
            expect(me, `seed ${seed}`).toMatchObject({ allianceId: ownId, power: 10 });
            expect(me).toEqual(entries.find(({ allianceId }) => allianceId === ownId));
        }
    });

    it("are missing from a list that has passed the place they move to", async () => {
        const ids = await insertAlliances(
            Array.from({ length: PAGE_SIZE + 3 }, (_, index) => ({ powers: [100 - index] }))
        );
        const player = await foundPlayer();
        const first = await player.alliances();
        await query(
            `update bases set power = 1000 where id =
                (select base_id from alliance_memberships where alliance_id = $1)`,
            [ids[PAGE_SIZE]]
        );

        const second = await player.alliances({ after: first.next! });

        expect(second.entries.map(({ rank, allianceId }) => ({ rank, allianceId }))).toEqual([
            { rank: 52, allianceId: ids[PAGE_SIZE + 1] },
            { rank: 53, allianceId: ids[PAGE_SIZE + 2] },
        ]);
    });
});

it("reads what is stored, without waiting for a save and without saving anything", async () => {
    const player = await foundPlayer();
    const trained = await app.inject({
        method: "POST",
        url: `/bases/${player.id}/training`,
        headers: player.headers,
        payload: { unitId: "guard", count: 1 },
    });
    expect(trained.statusCode, trained.body).toBeLessThan(300);
    now = addSeconds(now, 60);
    const row = async () =>
        (await query("select xmin, bases.* from bases where id = $1", [player.id])).rows;
    const before = await row();
    const client = await database!.db.$client.connect();
    try {
        // As a save that is in progress holds it.
        await client.query("begin");
        await client.query("select from bases where id = $1 for update", [player.id]);

        const { entries, me } = await player.page();

        // The guard is ready, but counts from the base's next save on.
        expect(me).toMatchObject({ rank: 1, power: 10 });
        expect(entries).toEqual([me]);
    } finally {
        await client.query("rollback");
        client.release();
    }
    expect(await row()).toEqual(before);
});

describe("refuses", () => {
    it("another player's base, one that doesn't exist and a caller without a token", async () => {
        const player = await foundPlayer();
        const other = await foundPlayer();

        for (const baseId of [other.id, randomUUID()]) {
            const answer = await player.read({}, baseId);
            expect(answer.statusCode).toBe(404);
            expect(answer.json()).toMatchObject({ error: "NOT_FOUND" });
        }
        const anonymous = await app.inject({ url: `/bases/${player.id}/leaderboards/power` });
        expect(anonymous.statusCode).toBe(401);
    });

    it("an unknown scope and a cursor it didn't give", async () => {
        const player = await foundPlayer();
        const id = randomUUID();

        for (const parameters of [
            { scope: "world" },
            { scope: "alliances" },
            { scope: "" },
            { after: "" },
            { after: "10" },
            { after: `10/${START.toISOString()}/not-an-id` },
            { after: `ten/${START.toISOString()}/${id}` },
            { after: `-1/${START.toISOString()}/${id}` },
            { after: `1e5/${START.toISOString()}/${id}` },
            { after: `10/yesterday/${id}` },
            { after: `10/0000-01-01T00:00:00.000Z/${id}` },
            { after: `10/${START.toISOString()}/${id}\0` },
        ]) {
            const answer = await player.read(parameters);
            expect(answer.statusCode, JSON.stringify(parameters)).toBe(400);
            expect(answer.json()).toMatchObject({ error: "BAD_REQUEST" });
        }
    });

    it("no cursor of its own, also with an id in capitals", async () => {
        const player = await foundPlayer(10);
        const [below] = await insertBases([{ power: 9 }]);
        await insertAlliances([{ powers: [8] }]);

        const after = `10/${START.toISOString()}/${player.id.toUpperCase()}`;
        expect(idsOf([await player.page({ after })])[0]).toBe(below);
        // One of a base whose time isn't known.
        expect(idsOf([await player.page({ after: `10//${player.id}` })])[0]).toBe(below);
        // One of the bases' names a place among the alliances too.
        expect((await player.alliances({ after })).entries).toMatchObject([{ rank: 1, power: 8 }]);
    });
});
