import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DomainEventBus,
    type AllianceBrowserEntryView,
} from "@4x-engine/application";
import { addSeconds } from "@4x-engine/core";
import {
    connect,
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    schema,
    type Connection,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { createPack, unbootedPack } from "./content-packs.js";
import { TEST_API, TEST_AUTH, withActionKeys } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const START = new Date("2026-01-01T00:00:00.123Z");
const PAGE_SIZE = 20;
const ALLIANCE_SIZE = 3;

let now = START;
let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let database: Connection | undefined;
/** Alliances hold at most three members and have tags. */
let app: FastifyInstance;
/** The same game without a limit on members. */
let uncapped: FastifyInstance;
/** The world of the running test: each has one of its own, so it lists only its own alliances. */
let worldId: string;
let worldNumber = 1;

async function appWith(base: Record<string, unknown>) {
    const directory = await createPack({
        resources: [{ id: "supply", starting: 0, defaultStorage: 100 }],
        buildings: [],
        base: { allianceTag: { minLength: 2, maxLength: 5 }, ...base },
        profile: { avatars: [{ id: "basic", default: true }] },
    });
    try {
        const services = createServices({
            pack: loadContentPack(directory),
            packIdentity: unbootedPack,
            clock: { now: () => now },
            random: cryptoRandom,
            unitOfWork: new PgUnitOfWork(database!.db),
            domainEvents: new DomainEventBus(() => {}),
            auth: TEST_AUTH,
        });
        return withActionKeys(
            buildApi(services, {
                ...TEST_API,
                authRateLimits: { requestsPerMinute: 0, newAccountsPerHour: 0 },
                maintenanceToken: "maintenance",
            })
        );
    } finally {
        await rm(directory, { force: true, recursive: true });
    }
}

beforeAll(async () => {
    postgres = await startPostgres();
    database = connect(await postgres.createDatabase());
    await runMigrations(database.db);
    await openFirstWorld(database.db, START);
    app = await appWith({ allianceSize: ALLIANCE_SIZE });
    uncapped = await appWith({});
});

afterAll(async () => {
    await app?.close();
    await uncapped?.close();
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

type Page = { alliances: Array<AllianceBrowserEntryView>; next: string | null };

/** A player with a base in the test's world. */
async function foundPlayer() {
    const { headers } = await createAccount(app);
    const founded = await app.inject({
        method: "POST",
        url: "/bases",
        headers,
        payload: { worldId },
    });
    expect(founded.statusCode).toBe(201);
    const { id } = founded.json<{ id: string }>();

    const browse = (query: Record<string, string | Array<string>> = {}, api = app) =>
        api.inject({ method: "GET", url: `/bases/${id}/alliances`, headers, query });
    const page = async (query: Record<string, string> = {}, api = app) => {
        const answer = await browse(query, api);
        expect(answer.statusCode, answer.body).toBe(200);
        return answer.json<Page>();
    };

    return {
        id,
        headers,
        browse,
        page,
        /** The names of the first page. */
        names: async (query: Record<string, string> = {}, api = app) =>
            (await page(query, api)).alliances.map(({ name }) => name),
        /** Every page of a search, from the first to the one without a `next`. */
        async pages(query: Record<string, string> = {}) {
            const pages = [await page(query)];
            for (let next = pages[0].next; next; next = pages.at(-1)!.next) {
                pages.push(await page({ ...query, after: next }));
            }
            return pages;
        },
        post: async (path: string, payload?: object) => {
            const answer = await app.inject({
                method: "POST",
                url: `/bases/${id}/alliance${path}`,
                headers,
                ...(payload ? { payload } : {}),
            });
            expect(answer.statusCode, answer.body).toBeLessThan(300);
            return answer.json<{ id: string }>();
        },
    };
}

type Player = Awaited<ReturnType<typeof foundPlayer>>;

async function join(player: Player, leader: Player, allianceId: string) {
    await player.post("/request", { allianceId });
    await leader.post("/approve", { baseId: player.id });
}

type AllianceSeed = {
    name: string;
    id?: string;
    tag?: string | null;
    members?: number;
    /** The power of its first members; the others have 0. */
    powers?: Array<number>;
    /** As Postgres reads it, so that it can be finer than a Date. */
    createdAt?: string;
};

/** Writes alliances and their members, bases included, straight into the test's world. */
async function insertAlliances(seeds: Array<AllianceSeed>) {
    const { accounts, bases, alliances, allianceMemberships } = schema;
    const rows = seeds.map((seed) => ({
        ...seed,
        id: seed.id ?? randomUUID(),
        memberIds: Array.from({ length: seed.members ?? 1 }, () => randomUUID()),
    }));
    const memberIds = rows.flatMap((row) => row.memberIds);
    const powers = new Map(
        rows.flatMap((row) =>
            (row.powers ?? []).map((power, index) => [row.memberIds[index], power] as const)
        )
    );
    await database!.db.insert(accounts).values(memberIds.map((id) => ({ id, createdAt: START })));
    await database!.db.insert(bases).values(
        memberIds.map((id, index) => ({
            id,
            accountId: id,
            homeWorldId: worldId,
            mapWorldId: worldId,
            name: `Member ${index}`,
            resources: {},
            resourcesAt: START,
            buildings: {},
            x: -1 - index,
            y: -1,
            version: 1,
            power: powers.get(id) ?? 0,
        }))
    );
    await database!.db.insert(alliances).values(
        rows.map(({ id, name, tag = null, memberIds: ids }) => ({
            id,
            worldId,
            name,
            tag,
            leaderBaseId: ids[0],
            memberCount: ids.length,
            createdAt: START,
        }))
    );
    for (const { id, createdAt } of rows) {
        if (createdAt) {
            await database!.db.$client.query("update alliances set created_at = $1 where id = $2", [
                createdAt,
                id,
            ]);
        }
    }
    await database!.db
        .insert(allianceMemberships)
        .values(
            rows.flatMap((row) =>
                row.memberIds.map((baseId) => ({ baseId, allianceId: row.id, joinedAt: START }))
            )
        );
    return rows;
}

/** Stores this power for a base, as a save would. */
async function setPower(baseId: string, power: number) {
    await database!.db.$client.query("update bases set power = $1 where id = $2", [power, baseId]);
}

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

type PoolClient = Awaited<ReturnType<Connection["db"]["$client"]["connect"]>>;

const spyOnQueries = (client: PoolClient) => vi.spyOn(client, "query");

/** The SQL of what a client was asked to send, as a string or as an object that has it. */
const textOf = (query: unknown) =>
    typeof query === "object" && query !== null && "text" in query
        ? String(query.text)
        : String(query);

/** An id that sorts by `index`. */
const orderedId = (index: number) =>
    `00000000-0000-4000-8000-${worldNumber.toString(16).padStart(4, "0")}${index.toString(16).padStart(8, "0")}`;

describe("listing", () => {
    it("lists the alliances of the base's own world, with the leader's profile", async () => {
        const leader = await foundPlayer();
        const member = await foundPlayer();
        const { id } = await leader.post("", { name: "Night Wolves", tag: "WLF" });
        await join(member, leader, id);
        const described = await app.inject({
            method: "PUT",
            url: `/bases/${leader.id}/alliance/description`,
            headers: leader.headers,
            payload: { description: "We hunt at night." },
        });
        expect(described.statusCode).toBe(200);
        const ownWorld = worldId;
        worldId = await openWorld();
        await insertAlliances([{ name: "Elsewhere" }]);
        const abroad = await foundPlayer();

        const listed = await member.browse();

        expect(listed.headers["cache-control"]).toBe("no-store");
        expect(listed.json()).toEqual({
            alliances: [
                {
                    id,
                    name: "Night Wolves",
                    tag: "WLF",
                    description: "We hunt at night.",
                    joinPolicy: "request",
                    requirements: { minPower: null },
                    memberCount: 2,
                    allianceSize: ALLIANCE_SIZE,
                    full: false,
                    power: 0,
                    leader: {
                        baseId: leader.id,
                        profile: {
                            baseId: leader.id,
                            name: expect.stringMatching(/^Base-/),
                            avatar: "basic",
                            frame: null,
                            motto: null,
                            allianceTag: "WLF",
                            power: 0,
                        },
                    },
                    createdAt: START.toISOString(),
                },
            ],
            next: null,
        });
        expect(worldId).not.toBe(ownWorld);
        expect(await abroad.names()).toEqual(["Elsewhere"]);
        expect(await abroad.names({ q: "wolves" })).toEqual([]);
    });

    it("shows who may join and what they need, closed alliances and strict ones too", async () => {
        const settings = [
            { joinPolicy: "open", requirements: { minPower: 1_000_000 } },
            { joinPolicy: "closed", requirements: { minPower: null } },
        ];
        for (const [index, payload] of settings.entries()) {
            const leader = await foundPlayer();
            await leader.post("", { name: `Alliance ${index}`, tag: `TAG${index}` });
            const changed = await app.inject({
                method: "PATCH",
                url: `/bases/${leader.id}/alliance/join-settings`,
                headers: leader.headers,
                payload,
            });
            expect(changed.statusCode, changed.body).toBe(200);
        }

        const { alliances } = await (await foundPlayer()).page();

        expect(
            alliances
                .toSorted((one, other) => one.name.localeCompare(other.name))
                .map(({ joinPolicy, requirements }) => ({ joinPolicy, requirements }))
        ).toEqual(settings);
    });

    it("is an empty page in a world without alliances", async () => {
        expect(await (await foundPlayer()).page()).toEqual({ alliances: [], next: null });
    });

    it("answers NOT_FOUND for another player's base and for none", async () => {
        const player = await foundPlayer();
        const other = await foundPlayer();

        for (const baseId of [other.id, randomUUID()]) {
            const answer = await app.inject({
                method: "GET",
                url: `/bases/${baseId}/alliances`,
                headers: player.headers,
            });
            expect(answer.statusCode).toBe(404);
            expect(answer.json()).toMatchObject({ error: "NOT_FOUND" });
        }
    });

    it("lists those with most power first, however many members share it, also when full", async () => {
        const newer = "2026-01-02T00:00:00Z";
        await insertAlliances([
            { name: "weak", members: 2, powers: [0, 4] },
            { name: "tied, full", members: 3, powers: [1, 2, 7], createdAt: newer },
            { name: "tied, one", powers: [10] },
            { name: "tied, one, newer", powers: [10], createdAt: newer },
            { name: "tied, two", members: 2, powers: [9.9, 0.1] },
            { name: "a little more", members: 3, powers: [9.901, 0.1] },
            { name: "none", members: 2, createdAt: newer },
        ]);
        const player = await foundPlayer();

        const { alliances } = await player.page();

        expect(alliances.map(({ name, power }) => [name, power])).toEqual([
            ["a little more", 10.001],
            ["tied, two", 10],
            ["tied, one, newer", 10],
            ["tied, one", 10],
            ["tied, full", 10],
            ["weak", 4],
            ["none", 0],
        ]);
    });

    it("lists those with room first without power, then most members, newest and lowest id", async () => {
        const newer = "2026-01-02T00:00:00Z";
        await insertAlliances([
            { name: "full", members: 3, createdAt: newer },
            { name: "one, high id", id: orderedId(2) },
            { name: "one, low id", id: orderedId(1) },
            { name: "one, newer", id: orderedId(3), createdAt: newer },
            { name: "two", members: 2 },
            { name: "over the limit", members: 4 },
        ]);
        const player = await foundPlayer();

        const { alliances } = await player.page();

        expect(alliances.map(({ name, memberCount, full }) => [name, memberCount, full])).toEqual([
            ["two", 2, false],
            ["one, newer", 1, false],
            ["one, low id", 1, false],
            ["one, high id", 1, false],
            ["over the limit", 4, true],
            ["full", 3, true],
        ]);
    });

    it("never calls an alliance full in a game without a limit", async () => {
        await insertAlliances([
            { name: "small" },
            { name: "large", members: 5 },
            { name: "middle", members: 3 },
        ]);
        const player = await foundPlayer();

        const { alliances } = await player.page({}, uncapped);

        expect(alliances.map(({ name, allianceSize, full }) => [name, allianceSize, full])).toEqual(
            [
                ["large", null, false],
                ["middle", null, false],
                ["small", null, false],
            ]
        );
    });

    it("counts only current members, and shows who leads now", async () => {
        const founder = await foundPlayer();
        const heir = await foundPlayer();
        const { id } = await founder.post("", { name: "Changing", tag: "CHG" });
        await join(heir, founder, id);
        now = addSeconds(now, 60);
        await founder.post("/leave");

        const { alliances } = await founder.page();

        expect(alliances).toMatchObject([{ id, memberCount: 1, leader: { baseId: heir.id } }]);
    });

    it("shows the successor of a leader whose account is deleted", async () => {
        const founder = await foundPlayer();
        const heir = await foundPlayer();
        const loner = await foundPlayer();
        const { id } = await founder.post("", { name: "Outlasting", tag: "OUT" });
        await loner.post("", { name: "Ending", tag: "END" });
        await join(heir, founder, id);
        const deletions = await Promise.all(
            [founder, loner].map(({ headers }) =>
                app.inject({ method: "POST", url: "/accounts/me/deletion", headers })
            )
        );
        expect(deletions.map(({ statusCode }) => statusCode)).toEqual([201, 201]);

        // Until it is carried out, the leader leads on.
        expect((await heir.page()).alliances).toMatchObject([
            { id, memberCount: 2, leader: { baseId: founder.id } },
            { name: "Ending", leader: { baseId: loner.id } },
        ]);

        now = addSeconds(now, 90 * 24 * 60 * 60);
        const pruned = await app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
        expect(pruned.statusCode, pruned.body).toBe(200);

        expect((await heir.page()).alliances).toMatchObject([
            { id, memberCount: 1, leader: { baseId: heir.id } },
        ]);
    });

    it("waits for no lock on an alliance or its leader's base, and reads a page in two queries", async () => {
        const seeds = await insertAlliances(
            Array.from({ length: PAGE_SIZE }, (_, index) => ({ name: `Locked ${index}` }))
        );
        const player = await foundPlayer();
        const spies = new Set<ReturnType<typeof spyOnQueries>>();
        const onAcquire = (client: PoolClient) => void spies.add(spyOnQueries(client));
        onTestFinished(() => {
            database!.db.$client.off("acquire", onAcquire);
            spies.forEach((spy) => spy.mockRestore());
        });

        await new PgUnitOfWork(database!.db).run(async ({ alliances, bases }) => {
            await alliances.lockById(seeds[0].id);
            await bases.lockByIds([seeds[0].memberIds[0]]);
            // This work has its connection already, so only those of the request are watched.
            database!.db.$client.on("acquire", onAcquire);
            expect((await player.page()).alliances).toHaveLength(PAGE_SIZE);
        });

        const queries = [...spies].flatMap((spy) =>
            spy.mock.calls.map(([query]: ReadonlyArray<unknown>) => textOf(query))
        );
        const reads = (table: string) =>
            queries.filter((query) => query.includes(`from "${table}"`));
        expect(reads("alliances")).toHaveLength(1);
        // The caller's own base, to see who owns it, and the leaders' profiles.
        expect(reads("bases")).toHaveLength(2);
        expect(queries.filter((query) => / for (update|share|no key|key)/.test(query))).toEqual([]);
    });
});

describe("searching", () => {
    it("finds part of a name or tag, ignoring case and the spaces around it", async () => {
        await insertAlliances([
            { name: "Night Wolves" },
            { name: "Bears", tag: "WOLF" },
            { name: "Foxes", tag: "FOX" },
        ]);
        const player = await foundPlayer();

        expect((await player.names({ q: "  wOL " })).toSorted()).toEqual(["Bears", "Night Wolves"]);
        expect(await player.names({ q: "t w" })).toEqual(["Night Wolves"]);
        expect(await player.names({ q: "owls" })).toEqual([]);
    });

    it("lists every alliance for a search of nothing or only spaces", async () => {
        await insertAlliances([{ name: "One", members: 2 }, { name: "Two" }]);
        const player = await foundPlayer();

        for (const q of ["", "    "]) {
            expect(await player.names({ q })).toEqual(["One", "Two"]);
        }
    });

    it("puts the alliance whose tag is the search first, even when full and weak", async () => {
        await insertAlliances([
            { name: "Large ABC", members: 2, powers: [500, 500] },
            { name: "Longer tag", tag: "ABCD", powers: [900] },
            { name: "Exact", tag: "aBc", members: 3, powers: [0.1] },
        ]);
        const player = await foundPlayer();

        expect(await player.names({ q: "Abc" })).toEqual(["Exact", "Large ABC", "Longer tag"]);
    });

    it.each([
        ["%", "100% Pure"],
        ["_", "under_score"],
        ["\\", "back\\slash"],
        ["0% p", "100% Pure"],
        ["r_s", "under_score"],
        ["k\\s", "back\\slash"],
        ["\\%", "odd\\%"],
    ])("matches %s literally", async (q, found) => {
        await insertAlliances(
            ["100% Pure", "100 Pure", "under_score", "underXscore", "back\\slash", "odd\\%"].map(
                (name) => ({ name })
            )
        );
        const player = await foundPlayer();

        const names = await player.names({ q });

        expect(names).toContain(found);
        expect(names.every((name) => name.toLowerCase().includes(q))).toBe(true);
    });

    it("ignores case, but not accents, in letters outside ASCII", async () => {
        await insertAlliances([
            { name: "Élan Vital", tag: "ÉLV" },
            { name: "Степные Волки", tag: "ВОЛК" },
            { name: "Straße" },
            { name: "龍の軍団", tag: "龍軍" },
        ]);
        const player = await foundPlayer();

        expect(await player.names({ q: "éLAN" })).toEqual(["Élan Vital"]);
        expect(await player.names({ q: "elan" })).toEqual([]);
        expect(await player.names({ q: "волк" })).toEqual(["Степные Волки"]);
        expect(await player.names({ q: "龍軍" })).toEqual(["龍の軍団"]);
        // One letter for one letter: ß stays itself.
        expect(await player.names({ q: "STRAßE" })).toEqual(["Straße"]);
        expect(await player.names({ q: "strasse" })).toEqual([]);
    });

    it("takes 50 characters, and answers INVALID_QUERY for 51 or a NUL", async () => {
        const name = "🐺".repeat(50);
        await insertAlliances([{ name }]);
        const player = await foundPlayer();

        expect(await player.names({ q: ` ${name} ` })).toEqual([name]);
        for (const q of [`${name}x`, "x".repeat(51), "a\0b"]) {
            const answer = await player.browse({ q });
            expect(answer.statusCode).toBe(400);
            expect(answer.json()).toMatchObject({ error: "INVALID_QUERY" });
        }
    });
});

describe("paging", () => {
    it("gives every alliance once, also when they tie to a fraction of a second", async () => {
        const seeds = await insertAlliances(
            Array.from({ length: 2 * PAGE_SIZE + 5 }, (_, index) => ({
                name: `Tied ${index}`,
                members: 1 + (index % 3),
                // Some differ by microseconds, which a cursor doesn't hold.
                createdAt: `2026-01-01T00:00:00.123${index % 2 ? "456" : ""}Z`,
            }))
        );
        const player = await foundPlayer();

        const pages = await player.pages();

        expect(pages.map(({ alliances }) => alliances.length)).toEqual([PAGE_SIZE, PAGE_SIZE, 5]);
        expect(pages.flatMap(({ alliances }) => alliances.map(({ id }) => id))).toEqual(
            // Two members, then one, then the full ones; the lower id first in each group.
            [2, 1, 3].flatMap((members) =>
                seeds
                    .filter(({ memberIds }) => memberIds.length === members)
                    .map(({ id }) => id)
                    .toSorted()
            )
        );
    });

    it("has no next page after exactly one full page", async () => {
        await insertAlliances(
            Array.from({ length: PAGE_SIZE }, (_, index) => ({ name: `Exactly ${index}` }))
        );
        const page = await (await foundPlayer()).page();

        expect(page.alliances).toHaveLength(PAGE_SIZE);
        expect(page.next).toBeNull();
    });

    it("goes on after an exact tag match on an earlier page or at its end", async () => {
        const seeds = await insertAlliances([
            // The smallest and full, so only its tag puts it first.
            { name: "Exact", tag: "é&", members: 3, createdAt: "2020-01-01T00:00:00Z" },
            ...Array.from({ length: 2 * PAGE_SIZE }, (_, index) => ({
                name: `Part É& ${index}`,
                members: 1 + (index % 3),
            })),
        ]);
        const player = await foundPlayer();

        const found = (await player.pages({ q: "É&" })).flatMap(({ alliances }) => alliances);

        expect(found).toHaveLength(seeds.length);
        expect(new Set(found.map(({ id }) => id)).size).toBe(seeds.length);
        expect(found[0].name).toBe("Exact");

        const [{ id, createdAt, memberCount }] = found;
        const search = Buffer.from("É&").toString("base64url");
        const rest = await player.page({
            q: "É&",
            after: `1/${memberCount}/${createdAt}/${id}/${search}`,
        });
        expect(rest.alliances.map((alliance) => alliance.id)).toEqual(
            found.slice(1, 1 + PAGE_SIZE).map((alliance) => alliance.id)
        );
    });

    it("goes on after an alliance that has disbanded since", async () => {
        await insertAlliances(
            Array.from({ length: PAGE_SIZE }, (_, index) => ({
                name: `Lasting ${index}`,
                createdAt: index === PAGE_SIZE - 1 ? "2025-01-01T00:00:00Z" : undefined,
            }))
        );
        const leader = await foundPlayer();
        now = new Date("2025-06-01T00:00:00Z");
        const { id } = await leader.post("", { name: "Brief", tag: "BRF" });
        now = START;
        const first = await leader.page();
        expect(first.alliances.at(-1)!.id).toBe(id);

        await leader.post("/disband");

        const second = await leader.page({ after: first.next! });
        expect(second.alliances.map(({ name }) => name)).toEqual([`Lasting ${PAGE_SIZE - 1}`]);
        expect(second.next).toBeNull();
    });

    it("goes on from the same place after the powers around it have changed", async () => {
        const seeds = await insertAlliances(
            Array.from({ length: PAGE_SIZE + 5 }, (_, index) => ({
                name: `Power ${100 - index}`,
                powers: [100 - index],
            }))
        );
        const player = await foundPlayer();
        const first = await player.page();
        expect(first.alliances.at(-1)!.power).toBe(81);

        const lastOfPage = seeds[PAGE_SIZE - 1];
        const next = seeds[PAGE_SIZE];
        await setPower(lastOfPage.memberIds[0], 1);
        await setPower(next.memberIds[0], 81.001);

        // The one that lost power comes again, and the one that gained some is missed.
        const second = await player.page({ after: first.next! });
        expect(second.alliances.map(({ power }) => power)).toEqual([79, 78, 77, 76, 1]);
    });

    it("tells sums apart that are the same number in JSON", async () => {
        const most = Number.MAX_SAFE_INTEGER;
        const seeds = await insertAlliances(
            Array.from({ length: PAGE_SIZE + 5 }, (_, index) => ({
                name: `Huge ${index}`,
                members: 4,
                powers: [most, most, most, index / 1000],
            }))
        );
        const player = await foundPlayer();

        const found = (await player.pages()).flatMap(({ alliances }) => alliances);

        expect(new Set(found.map(({ power }) => power))).toEqual(new Set([3 * most]));
        expect(found.map(({ id }) => id)).toEqual(seeds.map(({ id }) => id).toReversed());
    });

    it.each([1, 2, 3])(
        "pages through random alliances with many ties as a sort of all does, %i",
        async (seed) => {
            const random = seeded(seed);
            const pick = <T>(options: ReadonlyArray<T>) =>
                options[Math.floor(random() * options.length)];
            const seeds = await insertAlliances(
                Array.from({ length: 5 * PAGE_SIZE + 7 }, (_, index) => {
                    const members = pick([1, 2, 3, 4]);
                    return {
                        name: `${pick(["Wolf", "Bear"])} ${index}`,
                        tag: index === 50 ? "WOLF" : null,
                        members,
                        // Few sums, made up in many ways: 0.1 + 0.2 ties with 0.3.
                        powers: Array.from({ length: members }, () => pick([0, 0, 0.1, 0.2, 0.3])),
                        createdAt: `2026-01-0${pick([1, 2])}T00:00:00.123${pick(["", "456"])}Z`,
                    };
                })
            );
            const player = await foundPlayer();

            for (const q of ["", "wolf"]) {
                const wanted = seeds.filter(
                    ({ name, tag }) => name.toLowerCase().includes(q) || tag?.toLowerCase() === q
                );
                const inOrder = (withPower: boolean) =>
                    wanted
                        .map(({ id, tag, members, powers, createdAt }) => ({
                            id,
                            // Every key but the id counts down.
                            keys: [
                                Number(tag?.toLowerCase() === q),
                                withPower
                                    ? powers.reduce((sum, power) => sum + Math.round(power * 10), 0)
                                    : 0,
                                Number(members < ALLIANCE_SIZE),
                                members,
                                new Date(createdAt).getTime(),
                            ],
                        }))
                        .toSorted(
                            (one, other) =>
                                one.keys
                                    .map((key, index) => other.keys[index] - key)
                                    .find((difference) => difference !== 0) ??
                                (one.id < other.id ? -1 : 1)
                        )
                        .map(({ id }) => id);
                const idsOf = (pages: Array<Page>) =>
                    pages.flatMap(({ alliances }) => alliances.map(({ id }) => id));

                const pages = await player.pages({ q });
                expect(idsOf(pages)).toEqual(inOrder(true));

                // A cursor of the version before, from the first place of the order without power.
                const [first, ...others] = inOrder(false);
                const start = pages
                    .flatMap(({ alliances }) => alliances)
                    .find(({ id }) => id === first)!;
                const rest = await player.pages({
                    q,
                    after: [
                        start.tag?.toLowerCase() === q ? 1 : 0,
                        start.memberCount,
                        start.createdAt,
                        first,
                        Buffer.from(q).toString("base64url"),
                    ].join("/"),
                });
                expect(idsOf(rest)).toEqual(others);
            }
        }
    );

    it("gives a cursor that a server of the version before takes, and takes back its own", async () => {
        await insertAlliances([
            ...Array.from({ length: PAGE_SIZE }, (_, index) => ({
                name: `Strong ${index}`,
                powers: [10.25],
                id: orderedId(index),
            })),
            // Before all others in the order without power.
            { name: "Weak", members: 2, id: orderedId(100) },
        ]);
        const player = await foundPlayer();

        const { next } = await player.page();

        // What the version before reads a cursor with.
        const VersionBefore = z.tuple([
            z.enum(["0", "1"]),
            z.string().regex(/^\d{1,9}$/),
            z.iso.datetime().transform((time) => new Date(time)),
            z.uuid(),
            z.base64url(),
        ]);
        const [tagMatch, members, createdAt, id, search] = VersionBefore.parse(next!.split("/"));
        const last = orderedId(PAGE_SIZE - 1);
        expect([tagMatch, members, createdAt, id, search]).toEqual(["0", "1", START, last, ""]);

        // From there the version before found nothing more: the weak one comes first there.
        const before = `0/1/${createdAt.toISOString()}/${id}/`;
        expect(await player.names({ after: next! })).toEqual(["Weak"]);
        expect(await player.names({ after: before })).toEqual([]);
    });

    it("answers INVALID_QUERY for the cursor of another search", async () => {
        await insertAlliances(
            Array.from({ length: PAGE_SIZE + 1 }, (_, index) => ({ name: `Wolves ${index}` }))
        );
        const player = await foundPlayer();
        const unsearched = (await player.page()).next!;
        const searched = (await player.page({ q: "wolves" })).next!;

        // Only the spaces around it differ, which are no part of a search.
        expect((await player.page({ q: " wolves ", after: searched })).alliances).toHaveLength(1);
        for (const query of [
            { q: "wolves", after: unsearched },
            { q: "wolve", after: searched },
            { after: searched },
        ]) {
            const answer = await player.browse(query);
            expect(answer.statusCode).toBe(400);
            expect(answer.json()).toMatchObject({ error: "INVALID_QUERY" });
        }
    });

    it("answers BAD_REQUEST for a malformed cursor or a parameter given twice", async () => {
        const player = await foundPlayer();
        const time = START.toISOString();
        const id = randomUUID();
        const valid = `0/1/${time}/${id}/`;
        const withPower = (digits: string) => valid.replace("Z", `${digits}Z`);
        for (const after of [valid, withPower("000"), withPower("0310300"), withPower("0305")]) {
            expect((await player.browse({ after })).statusCode, after).toBe(200);
        }

        for (const query of [
            ...[
                "",
                "next",
                `${time}/${id}`,
                `0/1/${time}/${id}`,
                `${valid}/`,
                `2/1/${time}/${id}/`,
                `0/-1/${time}/${id}/`,
                `0/1.5/${time}/${id}/`,
                `0/9999999999/${time}/${id}/`,
                `0/1/yesterday/${id}/`,
                `0/1/0000-01-01T00:00:00Z/${id}/`,
                `0/1/${time}/me/`,
                withPower("03-5"),
                withPower("031.5"),
                withPower("031e5"),
                `0/1/${time}/${id}/%`,
            ].map((after) => ({ after })),
            { q: ["one", "two"] },
            { after: [valid, valid] },
        ]) {
            const answer = await player.browse(query);
            expect(answer.statusCode, JSON.stringify(query)).toBe(400);
            expect(answer.json(), JSON.stringify(query)).toMatchObject({ error: "BAD_REQUEST" });
        }
    });
});
