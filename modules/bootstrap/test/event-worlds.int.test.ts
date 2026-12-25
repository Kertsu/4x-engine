import { randomUUID } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DEFAULT_FREEZE_DELAY_MS,
    DomainEventBus,
    type BaseEventView,
} from "@4x-engine/application";
import { addSeconds, MS_PER_HOUR, scheduleIdOf } from "@4x-engine/core";
import {
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    schema,
    type Connection,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { copyFixturePack, unbootedPack } from "./content-packs.js";
import { TEST_API, TEST_AUTH } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const start = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => addSeconds(start, seconds);
const iso = (seconds: number) => at(seconds).toISOString();

/** What one upgrade scores in every scope, and what the first tier of each needs. */
const UPGRADE_POINTS = 10;
const CLAIM_SECONDS = 600;
/** When an hour-long window from `start` freezes. */
const FROZEN_AT = 3600 + DEFAULT_FREEZE_DELAY_MS / 1000;
const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "operator" };

const tiers = [{ points: UPGRADE_POINTS, reward: { resources: { alpha: 1 } } }];
const upgradeHour = {
    id: "upgrade-hour",
    durationSeconds: 3600,
    claimSeconds: CLAIM_SECONDS,
    rules: [{ on: "building.upgraded", points: UPGRADE_POINTS }],
    tiers,
    allianceTiers: tiers,
    rankRewards: { personal: [{ from: 1, to: 1, reward: { resources: { alpha: 1 } } }] },
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let pack: ReturnType<typeof loadContentPack>;
let database: Connection["db"];
let server: ReturnType<typeof createServices>;
let api: ReturnType<typeof buildApi>;
let now: Date;
let firstWorldId: string;

beforeAll(async () => {
    postgres = await startPostgres();
    const directory = await copyFixturePack();
    await writeFile(join(directory, "events.json"), JSON.stringify([upgradeHour]));
    pack = loadContentPack(directory);
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    const databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    await runMigrations(database);
    await openFirstWorld(database, start);
    [{ id: firstWorldId }] = await database.select().from(schema.worlds);
    now = start;
    server = createServices({
        pack,
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(database),
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
    });
    api = buildApi(server, { ...TEST_API, adminToken: "admin" });
    const open = api;
    onTestFinished(() => open.close());
});

type Player = { id: string; accountId: string; homeWorldId: string; allianceId: string };

/** Opens the next world now; returns its id. */
const openWorld = async () => (await server.worlds.openWorld("operator")).id;

/** A base founded now in the world, the only one in its alliance. */
async function insertPlayer(homeWorldId: string): Promise<Player> {
    const [id, accountId, allianceId] = [randomUUID(), randomUUID(), randomUUID()];
    const placed = await database.$count(schema.bases);
    await database.insert(schema.accounts).values({ id: accountId, name: "p", createdAt: now });
    await database.insert(schema.bases).values({
        id,
        accountId,
        homeWorldId,
        mapWorldId: homeWorldId,
        name: `base ${placed}`,
        resources: {},
        resourcesAt: now,
        buildings: {},
        x: -1 - placed,
        y: 0,
        version: 1,
    });
    await database.insert(schema.alliances).values({
        id: allianceId,
        worldId: homeWorldId,
        name: allianceId,
        leaderBaseId: id,
        createdAt: now,
    });
    await database
        .insert(schema.allianceMemberships)
        .values({ baseId: id, allianceId, joinedAt: now });

    return { id, accountId, homeWorldId, allianceId };
}

/** Starts an upgrade of the base now that ends at `endsAt`. */
const startUpgrade = ({ id }: Player, endsAt: Date) =>
    database.insert(schema.queueJobs).values({
        baseId: id,
        kind: "build",
        position: 0,
        target: "storehouse",
        amount: 1,
        startedAt: now,
        endsAt,
    });

/** A request of the player that settles and saves its base, and nothing else. */
const visit = ({ accountId, id }: Player) =>
    server.actions.within(
        { accountId, key: randomUUID(), requestHash: "visit" },
        () => {},
        () => server.profiles.updateProfile(accountId, id, {})
    );

const admin = async (method: "GET" | "POST", url: string, payload?: object) => {
    const answer = await api.inject({ method, url, headers: ADMIN, payload });

    return { status: answer.statusCode, body: answer.json() };
};

/** A request as the player's client sends it. */
async function ask(player: Player, method: "GET" | "POST", url: string, payload?: object) {
    const { accessToken } = await server.sessions.start(player.accountId);
    const answer = await api.inject({
        method,
        url,
        payload,
        headers: { authorization: `Bearer ${accessToken}`, "idempotency-key": randomUUID() },
    });

    return { status: answer.statusCode, body: answer.json() };
}

const eventsOf = async (player: Player): Promise<Array<BaseEventView>> =>
    (await ask(player, "GET", `/bases/${player.id}/events`)).body.events;

const claim = (player: Player, eventId: string, scope: "personal" | "alliance" = "personal") =>
    ask(player, "POST", `/bases/${player.id}/events/${eventId}/claim`, { tier: 0, scope });

/** The routes that create an hour from `startsAt` for some worlds, and the id of its window. */
const KINDS = [
    {
        kind: "window",
        url: "/admin/event-windows",
        list: "windows",
        request: (startsAt: string) => ({ templateId: upgradeHour.id, startsAt }),
        windowId: (id: string) => id,
    },
    {
        kind: "schedule",
        url: "/admin/event-schedules",
        list: "schedules",
        request: (anchorAt: string) => ({
            templateId: upgradeHour.id,
            anchorAt,
            periodSeconds: 86_400,
            slots: [{ offsetSeconds: 0 }],
        }),
        windowId: (id: string, startsAt: string) => `${id}:${startsAt}`,
    },
];

describe.each(KINDS)("a $kind for some worlds", ({ url, list, request, windowId }) => {
    /**
     * Creates one from `start` for these worlds (left out: every world); returns its window's id.
     */
    async function create(worldIds?: Array<string> | null): Promise<string> {
        const { status, body } = await admin("POST", url, { ...request(iso(0)), worldIds });
        expect(status).toBe(201);
        expect(body.worldIds).toEqual(worldIds ?? null);

        return windowId(body.id, iso(0));
    }

    it("counts and pays only their bases, and one for every world those of a later one", async () => {
        const secondWorldId = await openWorld();
        const [every, second] = [await create(), await create([secondWorldId])];
        const thirdWorldId = await openWorld();
        const [outsider, insider, newcomer] = [
            await insertPlayer(firstWorldId),
            await insertPlayer(secondWorldId),
            await insertPlayer(thirdWorldId),
        ];
        for (const player of [outsider, insider, newcomer]) {
            await startUpgrade(player, at(60));
        }

        now = at(120);
        for (const [player, windowIds] of [
            [outsider, [every]],
            [insider, [every, second]],
            [newcomer, [every]],
        ] as const) {
            const events = await eventsOf(player);
            const running = events.filter(({ state }) => state === "active");
            expect(new Set(running.map(({ eventId }) => eventId))).toEqual(new Set(windowIds));
            for (const { points, alliance } of running) {
                expect([points, alliance?.points]).toEqual([UPGRADE_POINTS, UPGRADE_POINTS]);
            }
            for (const scope of ["personal", "alliance"] as const) {
                expect((await claim(player, every, scope)).status).toBe(200);
                expect(await claim(player, second, scope)).toMatchObject(
                    player === insider
                        ? { status: 200 }
                        : { status: 404, body: { error: "UNKNOWN_EVENT" } }
                );
            }
        }

        const { rows } = await database.execute(
            `select base_id as id from event_progress where window_id = '${second}'`
        );
        expect(rows).toEqual([{ id: insider.id }]);
    });

    it("is refused for no world, one twice or one that doesn't exist", async () => {
        const secondWorldId = await openWorld();
        const refusal = async (worldIds: unknown) => {
            const { status, body } = await admin("POST", url, { ...request(iso(0)), worldIds });
            return [status, body.error];
        };

        expect(await refusal([])).toEqual([400, expect.stringMatching(/^INVALID_EVENT_/)]);
        // An id in capitals is the same world.
        for (const again of [secondWorldId, secondWorldId.toUpperCase()]) {
            expect(await refusal([secondWorldId, firstWorldId, again])).toEqual([
                400,
                expect.stringMatching(/^INVALID_EVENT_/),
            ]);
        }
        expect(await refusal(["second"])).toEqual([400, "BAD_REQUEST"]);
        expect(await refusal([firstWorldId, randomUUID()])).toEqual([404, "UNKNOWN_WORLD"]);
        expect((await admin("GET", url)).body[list]).toEqual([]);

        const worldIds = [secondWorldId.toUpperCase(), firstWorldId];
        const created = await admin("POST", url, { ...request(iso(0)), worldIds });
        expect(created).toMatchObject({
            status: 201,
            body: { worldIds: [secondWorldId, firstWorldId] },
        });
        await create();
        const listed: Array<{ worldIds: unknown }> = (await admin("GET", url)).body[list];
        expect(new Set(listed.map(({ worldIds: saved }) => saved))).toEqual(
            new Set([[secondWorldId, firstWorldId], null])
        );
    });

    it("pays nothing for the points an older server gave another world's base", async () => {
        const secondWorldId = await openWorld();
        const second = await create([secondWorldId]);
        const outsider = await insertPlayer(firstWorldId);
        // Has no points of its own, only its alliance's.
        const ally = await insertPlayer(firstWorldId);
        await database.execute(`
            update alliance_memberships set alliance_id = '${outsider.allianceId}'
            where base_id = '${ally.id}'
        `);
        await savedByOlderServer(outsider, second);
        await startUpgrade(outsider, at(60));

        now = at(120);
        expect((await claim(outsider, second)).body.error).toBe("UNKNOWN_EVENT");
        now = at(3600 + CLAIM_SECONDS);
        await visit(outsider);
        await visit(ally);

        const [progress] = await database.select().from(schema.eventProgress);
        expect(progress).toMatchObject({ points: UPGRADE_POINTS, delivered: true });
        expect(await database.$count(schema.eventClaims)).toBe(0);
        expect(await database.$count(schema.reports)).toBe(0);
        // So cleanup takes them, as any other.
        now = at(3 * 86_400);
        expect(await server.maintenance.run(MS_PER_HOUR)).toMatchObject({ eventProgress: 1 });
    });

    it("ranks and freezes only its worlds, whatever an older server saved in it", async () => {
        const [secondWorldId, thirdWorldId] = [await openWorld(), await openWorld()];
        const raceId = await create([secondWorldId, thirdWorldId]);
        const [outsider, insider] = [
            await insertPlayer(firstWorldId),
            await insertPlayer(secondWorldId),
        ];
        await savedByOlderServer(outsider, raceId);
        // Nobody loads these bases again before the freeze.
        await startUpgrade(outsider, at(60));
        await startUpgrade(insider, at(60));
        const board = async (scope: string, worldId: string) => {
            const path = `/events/${raceId}/leaderboard?scope=${scope}&worldId=${worldId}`;
            const { status, body } = await ask(outsider, "GET", `${path}&baseId=${outsider.id}`);
            return status === 200 ? body : [status, body.error];
        };

        for (const final of [false, true]) {
            now = at(final ? FROZEN_AT : 120);
            if (final) {
                expect(await server.freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });
            }
            const entryOf = (id: string) =>
                final ? [{ rank: 1, id, points: UPGRADE_POINTS }] : [];
            for (const [scope, id] of [
                ["personal", insider.id],
                ["alliance", insider.allianceId],
            ]) {
                expect(await board(scope, firstWorldId)).toEqual([404, "UNKNOWN_EVENT"]);
                expect(await board(scope, randomUUID())).toEqual([404, "UNKNOWN_WORLD"]);
                expect(await board(scope, secondWorldId)).toMatchObject({
                    final,
                    entries: entryOf(id),
                });
                expect(await board(scope, thirdWorldId)).toMatchObject({ final, entries: [] });
            }
            expect(await board("world", firstWorldId)).toMatchObject({
                final,
                entries: entryOf(secondWorldId),
                me: null,
            });
        }

        const prizes = await database.select().from(schema.prizes);
        expect(prizes.map(({ baseId }) => baseId)).toEqual([insider.id]);
        const ranks = await database.select().from(schema.eventRankings);
        expect(ranks.map(({ worldId }) => worldId)).toEqual(Array(3).fill(secondWorldId));
        // The freeze waits for the bases of the window's worlds, and leaves the others alone.
        const waiting = await database.select().from(schema.queueJobs);
        expect(waiting.map(({ baseId }) => baseId)).toEqual([outsider.id]);
    });
});

it.each([
    ["event_windows", "event_schedules"],
    ["event_schedules", "event_windows"],
])(
    "migrates only once no work of an older server runs, which reads %s first",
    async (...tables) => {
        const drizzle = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
        const file = (await readdir(drizzle)).find((name) =>
            name.endsWith("_events_for_worlds.sql")
        )!;
        const migration = await readFile(join(drizzle, file), "utf8");
        // As it was before.
        await database.execute(`
            drop table event_window_worlds;
            alter table event_windows drop column world_ids;
            alter table event_schedules drop column world_ids;
        `);

        let migrating: Promise<unknown> | undefined;
        await database.transaction(async (work) => {
            // As PgUnitOfWork begins, and a settle goes on.
            await work.execute("select pg_advisory_xact_lock_shared(4000000001)");
            await work.execute(`select from ${tables[0]}`);
            migrating = database.transaction((transaction) => transaction.execute(migration));
            migrating.catch(() => {});
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            await work.execute(`select from ${tables[1]}`);
        });

        await migrating;
        expect(await database.select().from(schema.eventWindowWorlds)).toEqual([]);
    }
);
it("lists the windows of one world, or of every world", async () => {
    const secondWorldId = await openWorld();
    const ids: Record<string, string> = {};
    for (const { kind, url, request, windowId } of KINDS) {
        for (const [name, worldIds] of [
            ["every", null],
            ["first", [firstWorldId]],
            ["second", [secondWorldId]],
        ] as const) {
            const { body } = await admin("POST", url, { ...request(iso(60)), worldIds });
            ids[`${kind} ${name}`] = windowId(body.id, iso(60));
        }
    }
    const laterWorldId = await openWorld();
    const player = await insertPlayer(firstWorldId);
    const list = async (query: string) => {
        const { status, body } = await ask(player, "GET", `/events${query}`);
        return status === 200
            ? body.events.map(({ id }: { id: string }) => id).toSorted()
            : [status, body.error];
    };
    const idsOf = (...names: Array<string>) =>
        KINDS.flatMap(({ kind }) => names.map((name) => ids[`${kind} ${name}`])).toSorted();

    expect(await list(`?worldId=${firstWorldId}`)).toEqual(idsOf("every", "first"));
    // Of any world, not only the player's.
    expect(await list(`?worldId=${secondWorldId.toUpperCase()}`)).toEqual(idsOf("every", "second"));
    expect(await list(`?worldId=${laterWorldId}`)).toEqual(idsOf("every"));
    expect(await list("")).toEqual(idsOf("every", "first", "second"));
    expect(await list(`?worldId=${randomUUID()}`)).toEqual([404, "UNKNOWN_WORLD"]);
    expect(await list("?worldId=first")).toEqual([400, "BAD_REQUEST"]);

    const { events } = (await ask(player, "GET", "/events")).body;
    expect(events.find(({ id }: { id: string }) => id === ids["window second"])).toMatchObject({
        worldIds: [secondWorldId],
    });
});

/** A window and a schedule's, both from 60 seconds after `start`, for these worlds. */
async function windowsFor(worldIds: Array<string> | null): Promise<Array<string>> {
    const ids: Array<string> = [];
    for (const { url, request, windowId } of KINDS) {
        const { body } = await admin("POST", url, { ...request(iso(60)), worldIds });
        ids.push(windowId(body.id, iso(60)));
    }

    return ids;
}

it("lets a match count only windows that are for all of its worlds", async () => {
    const [secondWorldId, thirdWorldId] = [await openWorld(), await openWorld()];
    const worldIds = [firstWorldId, secondWorldId];
    const [everyWorld, both, more, one] = [
        await windowsFor(null),
        await windowsFor(worldIds),
        await windowsFor([thirdWorldId, ...worldIds.toReversed()]),
        await windowsFor([firstWorldId, thirdWorldId]),
    ];
    const createMatch = (windowIds: Array<string>) =>
        admin("POST", "/admin/matches", { formatId: "weekly", worldIds, windowIds });

    // The format needs three windows.
    const [third] = everyWorld;
    for (const windowIds of [both, more]) {
        expect((await createMatch([...windowIds, third])).status).toBe(201);
    }
    for (const windowId of one) {
        const { status, body } = await createMatch([...both, windowId]);
        expect([status, body.error]).toEqual([400, "INVALID_MATCH"]);
        expect(body.message).toContain(windowId);
        expect(body.message).toContain(secondWorldId);
    }
});

/** Random numbers from 0 to 1 that a seed gives again. */
function seeded(seed: number): () => number {
    let state = seed;

    return () => {
        state = (Math.imul(state, 48_271) >>> 0) % 2_147_483_647 || 1;
        return state / 2_147_483_647;
    };
}

/** Seconds since `start`. */
const clock = () => (now.getTime() - start.getTime()) / 1000;

it("does what a simple model does with random windows, schedules, scores, claims and freezes", async () => {
    const seed = Math.floor(Math.random() * 2 ** 31);
    const random = seeded(seed);
    const below = (count: number) => Math.floor(random() * count);
    const pick = <T>(values: ReadonlyArray<T>) => values[below(values.length)];

    /** One hour-long window, and the worlds it is for. */
    type Hour = { id: string; from: number; worldIds: Array<string> | null };
    type Upgrade = { player: Player; startedAt: number; endsAt: number; saved: boolean };
    const worldIds = [firstWorldId, await openWorld(), await openWorld()];
    const players: Array<Player> = [];
    const hours: Array<Hour> = [];
    const upgrades: Array<Upgrade> = [];
    const claimed = new Set<string>();
    const frozenIds = new Set<string>();
    const settledTo = new Map<string, number>();

    const isFor = (hour: Hour, worldId: string) => hour.worldIds?.includes(worldId) ?? true;
    /** The upgrades of the player that count in the window, as of now or as last saved. */
    const counted = (hour: Hour, player: Player, onlySaved: boolean) =>
        upgrades.filter(
            ({ player: { id }, endsAt, saved }) =>
                id === player.id &&
                isFor(hour, player.homeWorldId) &&
                endsAt >= hour.from &&
                endsAt < hour.from + 3600 &&
                (saved || (!onlySaved && endsAt <= clock()))
        );
    const pointsOf = (hour: Hour, player: Player, onlySaved = false) =>
        counted(hour, player, onlySaved).length * UPGRADE_POINTS;
    const noteSettled = (player: Player) => {
        settledTo.set(player.id, clock());
        for (const upgrade of upgrades) {
            if (upgrade.player === player && upgrade.endsAt <= clock()) {
                upgrade.saved = true;
            }
        }
    };
    const stateOf = ({ from }: Hour) => {
        if (clock() < from) {
            return "upcoming";
        }
        if (clock() < from + 3600) {
            return "active";
        }
        return clock() < from + 3600 + CLAIM_SECONDS ? "ended" : "closed";
    };
    /** The world's bases with points, best first, from what is saved. */
    const boardOf = (hour: Hour, worldId: string) =>
        players
            .filter((player) => player.homeWorldId === worldId)
            .map((player) => ({
                id: player.id,
                points: pointsOf(hour, player, true),
                reachedAt: Math.max(...counted(hour, player, true).map(({ endsAt }) => endsAt)),
            }))
            .filter(({ points }) => points > 0)
            .toSorted(
                (left, right) =>
                    right.points - left.points ||
                    left.reachedAt - right.reachedAt ||
                    (left.id < right.id ? -1 : 1)
            )
            .map(({ id, points }, index) => ({ rank: index + 1, id, points }));

    const steps: Array<() => Promise<void>> = [
        async function schedule() {
            const { kind, url, request, windowId } = pick(KINDS);
            const some = worldIds.filter(() => random() < 0.5);
            const scope = some.length === 0 ? null : some;
            // Never now: a base settled this very moment has passed by what it did until now.
            const from = clock() + pick([600, 1800]);
            const untilAt = kind === "schedule" ? iso(from + 7200) : undefined;
            const { status, body } = await admin("POST", url, {
                ...request(iso(from)),
                ...(kind === "schedule" && { periodSeconds: 3600, untilAt }),
                worldIds: scope,
            });
            expect(status).toBe(201);
            for (const offset of kind === "schedule" ? [0, 3600] : [0]) {
                const id = windowId(body.id, iso(from + offset));
                hours.push({ id, from: from + offset, worldIds: scope });
            }
        },
        async function upgrade() {
            const player = pick(players);
            if (upgrades.some((other) => other.player === player && !other.saved)) {
                await visit(player);
                noteSettled(player);
                return;
            }
            // Between the whole minutes that windows start and end at, and one exactly at them.
            const endsAt = clock() + pick([600, 1777, 1800, 2711]);
            upgrades.push({ player, startedAt: clock(), endsAt, saved: false });
            await startUpgrade(player, at(endsAt));
        },
        async function claimTier() {
            const [player, hour] = [pick(players), pick(hours)];
            const state = stateOf(hour);
            const expected = () => {
                if (!isFor(hour, player.homeWorldId)) {
                    return "UNKNOWN_EVENT";
                }
                if (state === "upcoming" || state === "closed") {
                    return state === "upcoming" ? "EVENT_NOT_STARTED" : "EVENT_CLOSED";
                }
                if (pointsOf(hour, player) === 0) {
                    return "TIER_NOT_REACHED";
                }
                return claimed.has(`${hour.id} ${player.id}`) ? "ALREADY_CLAIMED" : undefined;
            };
            const error = expected();

            const { body } = await claim(player, hour.id);

            expect(body.error, `${state} for ${hour.worldIds?.join()}`).toBe(error);
            if (error === undefined) {
                claimed.add(`${hour.id} ${player.id}`);
                noteSettled(player);
            }
        },
        async function pass() {
            now = at(clock() + pick([600, 1200, 1800]));
        },
        async function freeze() {
            const due = hours.filter(
                ({ id, from }) => !frozenIds.has(id) && clock() >= from + FROZEN_AT
            );
            expect((await server.freezer.freezeDue()).frozenWindows).toBe(due.length);
            for (const hour of due) {
                frozenIds.add(hour.id);
                const end = hour.from + 3600;
                for (const player of players) {
                    const isUnsettled = upgrades.some(
                        (upgrade) =>
                            upgrade.player === player && !upgrade.saved && upgrade.startedAt < end
                    );
                    if (
                        isFor(hour, player.homeWorldId) &&
                        isUnsettled &&
                        settledTo.get(player.id)! < end
                    ) {
                        noteSettled(player);
                    }
                }
            }
        },
        async function openAnother() {
            if (worldIds.length < 5) {
                worldIds.push(await openWorld());
                for (let count = 0; count < 2; count++) {
                    await joinWorld(worldIds.at(-1)!);
                }
            }
        },
    ];
    const joinWorld = async (worldId: string) => {
        const player = await insertPlayer(worldId);
        players.push(player);
        settledTo.set(player.id, clock());
    };
    const compare = async () => {
        const player = pick(players);
        const lookahead = clock() + 86_400;
        const listed = (worldId: string) =>
            hours.filter(
                (hour) =>
                    isFor(hour, worldId) && stateOf(hour) !== "closed" && hour.from <= lookahead
            );
        expect(
            new Map((await eventsOf(player)).map(({ eventId, points }) => [eventId, points]))
        ).toEqual(
            new Map(listed(player.homeWorldId).map((hour) => [hour.id, pointsOf(hour, player)]))
        );

        const [worldId, hour] = [pick(worldIds), pick(hours)];
        const { events } = (await ask(player, "GET", `/events?worldId=${worldId}`)).body;
        expect(events.map(({ id }: { id: string }) => id).toSorted()).toEqual(
            listed(worldId)
                .map(({ id }) => id)
                .toSorted()
        );
        const url = `/events/${hour.id}/leaderboard?worldId=${worldId}`;
        const { body } = await ask(player, "GET", url);
        if (isFor(hour, worldId)) {
            expect([body.final, body.entries]).toEqual([
                frozenIds.has(hour.id),
                boardOf(hour, worldId),
            ]);
        } else {
            expect(body.error).toBe("UNKNOWN_EVENT");
        }
    };

    try {
        for (const worldId of [...worldIds, ...worldIds]) {
            await joinWorld(worldId);
        }
        await steps[0]();
        // More upgrades and time than the rest.
        const likely = [...steps, steps[0], steps[1], steps[1], steps[1], steps[2], steps[3]];
        for (let index = 0; index < 150; index++) {
            await pick(likely)();
            await compare();
        }

        // Everyone comes back once all is over: each has its tiers, and each world its winners.
        now = at(clock() + 86_400);
        await steps[4]();
        for (const player of players) {
            await visit(player);
            noteSettled(player);
        }
        const key = (hour: Hour, player: Player) => `${hour.id} ${player.id}`;
        const claims = await database.select().from(schema.eventClaims);
        for (const scope of ["personal", "alliance"]) {
            expect(
                claims
                    .filter((paid) => paid.scope === scope)
                    .map(({ windowId, baseId }) => `${windowId} ${baseId}`)
                    .toSorted()
            ).toEqual(
                hours
                    .flatMap((hour) =>
                        players
                            .filter((player) => pointsOf(hour, player) > 0)
                            .map((player) => key(hour, player))
                    )
                    .toSorted()
            );
        }
        const prizes = await database.select().from(schema.prizes);
        const winners = hours.flatMap((hour) =>
            worldIds.flatMap((worldId) =>
                boardOf(hour, worldId)
                    .slice(0, 1)
                    .map(({ id }) => `${hour.id} ${id}`)
            )
        );
        expect(prizes).toHaveLength(winners.length);
        expect(new Set(prizes.map(({ sourceId, baseId }) => `${sourceId} ${baseId}`))).toEqual(
            new Set(winners)
        );
        // Otherwise it showed little.
        expect(hours.filter((hour) => hour.worldIds !== null).length).toBeGreaterThan(5);
        expect(prizes.length).toBeGreaterThan(5);
    } catch (error) {
        throw new Error(`with seed ${seed}`, { cause: error });
    }
});

/** What a server that knows no `worldIds` saves when the base scores in the hour from `start`. */
async function savedByOlderServer(player: Player, windowId: string) {
    const key = { baseId: player.id, windowId };
    const saved = { points: UPGRADE_POINTS, reachedAt: at(30) };
    const window =
        scheduleIdOf(windowId) === null
            ? {}
            : {
                  windowTemplateId: upgradeHour.id,
                  windowStartsAt: at(0),
                  windowEndsAt: at(3600),
                  windowCreatedAt: at(0),
              };
    const worldId = player.homeWorldId;
    await database
        .insert(schema.eventProgress)
        .values({ ...key, ...saved, ...window, worldId, delivered: false });
    await database.insert(schema.eventAlliancePoints).values({
        ...key,
        ...saved,
        worldId,
        allianceId: player.allianceId,
        windowEndsAt: at(3600),
    });
    await database.insert(schema.eventWorldPoints).values({ ...key, ...saved, worldId });
}
