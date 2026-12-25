import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DEFAULT_FREEZE_DELAY_MS,
    DomainEventBus,
    PruneService,
    type EventClaimView,
    type LeaderboardView,
    type ServiceDependencies,
} from "@4x-engine/application";
import {
    addMilliseconds,
    addSeconds,
    MS_PER_DAY,
    MS_PER_HOUR,
    scheduleIdOf,
    type ContentPack,
    type EventScope,
    type EventTemplate,
    type EventWindow,
    type TierScope,
    type Work,
} from "@4x-engine/core";
import {
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    schema,
    type Connection,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { copyFixturePack, fixturePack, unbootedPack } from "./content-packs.js";
import { TEST_AUTH, TEST_API } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pack = loadContentPack(fixturePack);

const start = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => addSeconds(start, seconds);
const DAY = 86_400;
const HISTORY_MS = 30 * MS_PER_DAY;
const MARGIN_MS = 24 * MS_PER_HOUR;
/** When an hour-long window from `start` that settles at once freezes, with the default delay. */
const FROZEN_AT = 3600 + DEFAULT_FREEZE_DELAY_MS / 1000;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    await runMigrations(database);
    await openFirstWorld(database, start);
    now = start;
});

/** A server of its own: the services over another connection pool, on the shared clock. */
function startServer(changes: Partial<ServiceDependencies> = {}) {
    return createServices({
        pack,
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(connectForTest(databaseUrl)),
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
        eventHistoryMs: HISTORY_MS,
        ...changes,
    });
}

type Server = ReturnType<typeof startServer>;

const withEvents = (change: Partial<EventTemplate>): ContentPack => ({
    ...pack,
    events: pack.events.map((template) => ({ ...template, ...change })),
});

type Player = { id: string; accountId: string; homeWorldId: string };

const FIRST_WORLD = "select id from worlds where number = 1";

/** Opens the next world at `start`; returns its id. */
async function insertWorld(): Promise<string> {
    const id = randomUUID();
    const number = (await database.$count(schema.worlds)) + 1;
    await database
        .insert(schema.worlds)
        .values({ id, number, name: `World ${number}`, openedAt: start });

    return id;
}

/** Bases founded at `start` in `homeWorldId` (default: World 1), in id order. */
async function insertPlayers(count: number, homeWorldId?: string): Promise<Array<Player>> {
    const worldId = homeWorldId ?? (await query<{ id: string }>(FIRST_WORLD))[0].id;
    const players = Array.from({ length: count }, () => ({
        id: randomUUID(),
        accountId: randomUUID(),
        homeWorldId: worldId,
    })).toSorted((left, right) => (left.id < right.id ? -1 : 1));
    const placed = await database.$count(schema.bases);
    await database
        .insert(schema.accounts)
        .values(players.map(({ accountId }) => ({ id: accountId, name: "p", createdAt: start })));
    await database.insert(schema.bases).values(
        players.map((player, index) => ({
            ...player,
            mapWorldId: player.homeWorldId,
            name: `base ${placed + index}`,
            resources: {},
            resourcesAt: start,
            buildings: {},
            x: -1 - placed - index,
            y: 0,
            version: 1,
        }))
    );

    return players;
}

async function insertAlliance(members: Array<Player>): Promise<string> {
    const id = randomUUID();
    await database.insert(schema.alliances).values({
        id,
        worldId: members[0].homeWorldId,
        name: id,
        leaderBaseId: members[0].id,
        createdAt: start,
    });
    await database
        .insert(schema.allianceMemberships)
        .values(members.map((member) => ({ baseId: member.id, allianceId: id, joinedAt: start })));

    return id;
}

/** A one-off window from `start`, an hour long. */
async function insertWindow(templateId = "gather-sprint", startsAt = start): Promise<EventWindow> {
    const window = {
        id: randomUUID(),
        templateId,
        startsAt,
        endsAt: addSeconds(startsAt, 3600),
        createdAt: start,
        worldIds: null,
    };
    await database.insert(schema.eventWindows).values(window);

    return window;
}

type Score = {
    points?: number;
    reachedAt?: Date | null;
    alliance?: { id: string; points: number };
    world?: { id: string; points: number };
    delivered?: boolean;
};

/** What a save leaves of a base's points in a window, in its home world. */
async function score(
    player: Player,
    window: EventWindow,
    { points = 0, reachedAt = at(60), alliance, world, delivered = false }: Score
) {
    const key = { baseId: player.id, windowId: window.id };
    const scheduled = scheduleIdOf(window.id) !== null;
    await database.insert(schema.eventProgress).values({
        ...key,
        worldId: player.homeWorldId,
        points,
        reachedAt,
        delivered,
        ...(scheduled && {
            windowTemplateId: window.templateId,
            windowStartsAt: window.startsAt,
            windowEndsAt: window.endsAt,
            windowCreatedAt: window.createdAt,
        }),
    });
    if (alliance) {
        await database.insert(schema.eventAlliancePoints).values({
            ...key,
            allianceId: alliance.id,
            worldId: player.homeWorldId,
            windowEndsAt: window.endsAt,
            points: alliance.points,
            reachedAt,
        });
    }
    if (world) {
        await database
            .insert(schema.eventWorldPoints)
            .values({ ...key, worldId: world.id, points: world.points, reachedAt });
    }
}

/** A request of the player that settles and saves its base, and nothing else. */
const visit = (server: Server, { accountId, id }: Player) =>
    server.actions.within(
        { accountId, key: randomUUID(), requestHash: "visit" },
        () => {},
        () => server.profiles.updateProfile(accountId, id, {})
    );

/** Claims the first tier as the player's route does, with `key` to tell a repeat by. */
async function claim(
    server: Server,
    { accountId, id }: Player,
    window: EventWindow,
    scope: TierScope = "personal",
    key: string = randomUUID()
) {
    let isRepeat = false;
    const claimed = await server.actions.within(
        { accountId, key, requestHash: "claim" },
        () => (isRepeat = true),
        () => server.events.claimTier(accountId, id, window.id, 0, scope)
    );

    return { claimed, isRepeat };
}

const query = async <Row extends Record<string, unknown>>(text: string) =>
    (await database.execute<Row>(text)).rows;

/** The base's prizes, oldest first. */
const prizesOf = ({ id }: Player) =>
    query<{ sourceId: string; details: object; reward: object }>(`
        select source_id as "sourceId", details, reward from prizes where base_id = '${id}'
        order by created_at, id
    `);

/** The event rewards in the base's inbox, oldest first. */
const rewardsOf = ({ id }: Player) =>
    query<{ id: string; payload: object }>(`
        select id, payload from reports where base_id = '${id}' and id like 'event%'
        order by sequence
    `);

/** How many rows of a window each table has that holds what bases did in it. */
async function progressRows(windowId: string) {
    const count = (table: string) =>
        `(select count(*)::int from ${table} where window_id = '${windowId}')`;
    const [counts] = await query(`
        select ${count("event_progress")} as "progress", ${count("event_claims")} as "claims",
            ${count("event_alliance_points")} as "alliancePoints",
            ${count("event_world_points")} as "worldPoints"
    `);

    return counts;
}

const NO_PROGRESS = { progress: 0, claims: 0, alliancePoints: 0, worldPoints: 0 };

/** How many ranks of a window are saved, by scope. */
async function savedRanks(windowId: string): Promise<Record<string, number>> {
    const rows = await query<{ scope: string; count: number }>(`
        select scope, count(*)::int as count from event_rankings
        where window_id = '${windowId}' group by scope
    `);

    return Object.fromEntries(rows.map(({ scope, count }) => [scope, count]));
}

const resultsOf = async (windowId: string) =>
    (await database.select().from(schema.eventResults)).filter((row) => row.windowId === windowId);

/** The first page of a leaderboard of `worldId` (default: the player's), with the player's entry. */
const leaderboardOf = (
    server: Server,
    player: Player,
    window: EventWindow,
    scope: EventScope = "personal",
    worldId = player.homeWorldId
) => server.events.leaderboard(player.accountId, window.id, { scope, worldId, baseId: player.id });

/** The statement that takes the lock a freeze and a refund of points in the window take. */
const windowLock = ({ id }: EventWindow) =>
    // 1 is EVENT_WINDOW_LOCK_CLASS.
    `select pg_advisory_xact_lock(1, hashtext('${id}'))`;

/** Holds a lock in a transaction of its own until `release`. */
async function holdLock(statement: string) {
    const client = await database.$client.connect();
    await client.query("begin");
    const { rowCount } = await client.query(statement);

    return {
        rowCount,
        async release() {
            await client.query("rollback");
            client.release();
        },
    };
}

/** Counts the rows of the event tables that the last ordinary unit of work read. */
class CountingUnitOfWork extends PgUnitOfWork {
    rowsRead: Record<string, number> = {};

    override run<T>(work: Work<T>): Promise<T> {
        return super.run(async (repositories) => {
            const db: Connection["db"] = Reflect.get(repositories.accounts, "db");
            // Postgres adds up what a session read, also over earlier transactions.
            const countRows = async () => {
                const { rows } = await db.execute<{ name: string; count: number }>(`
                    select relname as name,
                        (seq_tup_read + coalesce(idx_tup_fetch, 0))::int as count
                    from pg_stat_xact_user_tables where relname like 'event\\_%'
                `);
                return new Map(rows.map(({ name, count }) => [name, count]));
            };
            const before = await countRows();
            const result = await work(repositories);
            this.rowsRead = Object.fromEntries(
                [...(await countRows())].map(([name, count]) => [
                    name,
                    count - (before.get(name) ?? 0),
                ])
            );
            return result;
        });
    }
}

describe("a settle", () => {
    it("reads as many event rows after 3,000 finished events as after 1,000", async () => {
        const members = await insertPlayers(3);
        const allianceId = await insertAlliance(members);
        const running = await insertWindow("gather-sprint", at(-60));
        const closing = await insertWindow("gather-sprint", at(-3900));
        for (const member of members) {
            await score(member, running, { points: 5, alliance: { id: allianceId, points: 10 } });
            await score(member, closing, { points: 5, alliance: { id: allianceId, points: 10 } });
        }
        // Finished events with everything they ever saved, as if cleanup had never run.
        const finish = (from: number, to: number) =>
            database.execute(`
                create temp table finished as
                    select gen_random_uuid() as id,
                        timestamptz '${start.toISOString()}' - i * interval '1 hour' as ended_at
                    from generate_series(${from}, ${to}) i;
                insert into event_windows (id, template_id, starts_at, ends_at, created_at)
                    select id, 'gather-sprint', ended_at, ended_at, ended_at from finished;
                insert into event_progress (base_id, window_id, points, delivered)
                    select b.id, f.id, 1, true from finished f, bases b;
                insert into event_claims (base_id, window_id, tier)
                    select b.id, f.id, 0 from finished f, bases b;
                insert into event_alliance_points
                    (base_id, window_id, alliance_id, window_ends_at, points)
                    select b.id, f.id, '${allianceId}', ended_at, 1 from finished f, bases b;
                insert into event_results (window_id, template_id, starts_at, ends_at, created_at,
                    claim_ends_at, finalized_at)
                    select id, 'gather-sprint', ended_at, ended_at, ended_at,
                        ended_at + interval '10 minutes', ended_at from finished;
                insert into event_rankings
                    (window_id, scope, world_id, rank, id, points, claim_ends_at)
                    select id, 'alliance', '${members[0].homeWorldId}', 1, '${allianceId}', 3,
                        ended_at + interval '10 minutes' from finished;
                drop table finished;
                analyze;
            `);
        const counting = new CountingUnitOfWork(connectForTest(databaseUrl, { poolSize: 1 }));
        const { bases } = startServer({ unitOfWork: counting });
        const readBase = async () => {
            await bases.getBase(members[0].accountId, members[0].id);
            return counting.rowsRead;
        };
        now = at(60);

        await finish(1, 1000);
        const before = await readBase();
        await finish(1001, 3000);

        expect(await readBase()).toEqual(before);
        // Two events are open, with three players' rows; planning a query reads a few more.
        expect(Object.values(before).reduce((sum, count) => sum + count)).toBeLessThan(40);
    });

    it("reads no windows that are only for other worlds, however many are open", async () => {
        const [player] = await insertPlayers(1);
        const [home, other] = [player.homeWorldId, await insertWorld()];
        // Windows from an hour ago until in an hour.
        const open = (count: number, worldIds: string) =>
            database.execute(`
                with added as (
                    insert into event_windows
                            (id, template_id, starts_at, ends_at, created_at, world_ids)
                        select gen_random_uuid(), 'gather-sprint', '${at(-3600).toISOString()}',
                            '${at(3600).toISOString()}', '${at(-3600).toISOString()}', ${worldIds}
                        from generate_series(1, ${count})
                        returning id, ends_at, world_ids
                )
                insert into event_window_worlds (window_id, world_id, ends_at)
                    select id, unnest(world_ids), ends_at from added;
                analyze;
            `);
        const counting = new CountingUnitOfWork(connectForTest(databaseUrl, { poolSize: 1 }));
        const { bases, events } = startServer({ unitOfWork: counting });
        now = at(60);
        await open(3, "null");
        await open(2, `array['${other}', '${home}']::uuid[]`);
        await open(2000, `array['${other}']::uuid[]`);

        await bases.getBase(player.accountId, player.id);
        const settling = counting.rowsRead;
        const listed = await events.getBaseEvents(player.accountId, player.id);

        expect(settling).toMatchObject({ event_windows: 5, event_window_worlds: 2 });
        expect(listed).toHaveLength(5);
        // The settle, and the list itself.
        expect(counting.rowsRead).toMatchObject({ event_windows: 10, event_window_worlds: 4 });
    });
});

describe("a player who was away", () => {
    it("still gets personal and alliance tiers after the history ended, once", async () => {
        const server = startServer();
        const [away, mate, idle] = await insertPlayers(3);
        const allianceId = await insertAlliance([away, mate, idle]);
        const window = await insertWindow();
        await score(away, window, { points: 30, alliance: { id: allianceId, points: 40 } });
        await score(mate, window, { points: 12, alliance: { id: allianceId, points: 25 } });

        now = at(2 * DAY);
        await visit(server, mate);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
            frozenWindows: 1,
            eventProgress: 1,
        });
        now = at(200 * DAY);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
            frozenWindows: 0,
            eventProgress: 0,
            eventRankings: 2,
        });

        // Only what the two who haven't come back are owed is left.
        expect(await progressRows(window.id)).toMatchObject({ progress: 1, alliancePoints: 1 });
        expect(await savedRanks(window.id)).toEqual({ alliance: 1 });

        await visit(server, away);
        await visit(server, idle);
        const alliance = { allianceId, alliancePoints: 65, allianceTiers: [0, 1] };
        expect(await rewardsOf(away)).toMatchObject([
            { id: `event:${window.id}`, payload: { points: 30, tiers: [0, 1], ...alliance } },
        ]);
        expect(await rewardsOf(idle)).toMatchObject([
            { id: `event:${window.id}`, payload: { points: 0, tiers: [], ...alliance } },
        ]);

        // With everyone paid, the rest goes, and nobody is paid again.
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ eventProgress: 2 });
        expect(await progressRows(window.id)).toEqual(NO_PROGRESS);
        for (const player of [away, mate, idle]) {
            await visit(server, player);
            expect(await rewardsOf(player)).toHaveLength(1);
        }
    });

    it("is paid by its alliance when claiming ended, not the one it has since", async () => {
        const server = startServer();
        const [scorer, leaver, joiner] = await insertPlayers(3);
        const allianceId = await insertAlliance([scorer, leaver]);
        const window = await insertWindow();
        await score(scorer, window, { alliance: { id: allianceId, points: 60 } });
        // The event ends after an hour, and claiming ten minutes later.
        await query(`
            update alliance_memberships set left_at = '${at(3700).toISOString()}'
            where base_id = '${leaver.id}'
        `);
        await database
            .insert(schema.allianceMemberships)
            .values({ baseId: joiner.id, allianceId, joinedAt: at(3700), leftAt: at(9000) });

        for (const days of [2, 100]) {
            now = at(days * DAY);
            await server.maintenance.run(MARGIN_MS);
        }
        await visit(server, leaver);
        await visit(server, joiner);

        expect(await rewardsOf(leaver)).toEqual([]);
        expect(await rewardsOf(joiner)).toMatchObject([{ payload: { allianceTiers: [0, 1] } }]);
    });

    it("has its rank prizes, also when no pass ran for longer than the history", async () => {
        const server = startServer();
        const [first, second] = await insertPlayers(2);
        const window = await insertWindow("gather-race");
        await score(first, window, { points: 20 });
        await score(second, window, { points: 10 });

        now = at(100 * DAY);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ frozenWindows: 1 });

        expect(await prizesOf(first)).toMatchObject([
            { sourceId: window.id, details: { rank: 1 }, reward: { resources: { alpha: 100 } } },
        ]);
        expect(await prizesOf(second)).toMatchObject([{ details: { rank: 2 } }]);
    });
});

describe("a claim sent again", () => {
    it("gets the same answer and is paid once, also after cleanup", async () => {
        const [one, other] = [startServer(), startServer()];
        const [player] = await insertPlayers(1);
        const allianceId = await insertAlliance([player]);
        const window = await insertWindow();
        await score(player, window, { points: 30, alliance: { id: allianceId, points: 70 } });
        const resources = async () =>
            (await one.bases.getBase(player.accountId, player.id)).resources;
        const repeats: Array<{ key: string; scope: TierScope; claimed: EventClaimView }> = [];
        now = at(3660);

        for (const scope of ["personal", "alliance"] as const) {
            const key = randomUUID();
            const before = await resources();
            const answers = await Promise.all([
                claim(one, player, window, scope, key),
                claim(other, player, window, scope, key),
            ]);
            expect(answers.filter(({ isRepeat }) => isRepeat)).toHaveLength(1);
            expect(answers[1].claimed).toEqual(answers[0].claimed);
            const [[resourceId, credited]] = Object.entries(answers[0].claimed.resources);
            expect(credited).toBeGreaterThan(0);
            const paid = await resources();
            expect(paid[resourceId].amount).toBe((before[resourceId]?.amount ?? 0) + credited);

            repeats.push({ key, scope, claimed: answers[0].claimed });
        }

        // The event is over, and its rows are gone before the keys are.
        now = at(4201);
        await visit(one, player);
        expect(await one.maintenance.run(0)).toMatchObject({ eventProgress: 1, actionKeys: 0 });
        const left = await resources();
        for (const { key, scope, claimed } of repeats) {
            expect(await claim(one, player, window, scope, key)).toEqual({
                claimed,
                isRepeat: true,
            });
        }
        expect(await resources()).toEqual(left);

        // Without its key it is a new claim, and those have ended.
        now = at(2 * DAY);
        // The claims' keys, and the visit's.
        expect(await one.maintenance.run(0)).toMatchObject({ actionKeys: 3 });
        for (const { key, scope } of repeats) {
            await expect(claim(one, player, window, scope, key)).rejects.toThrow("EVENT_CLOSED");
        }
    });
});

describe("cleanup", () => {
    it("deletes nothing of a window that isn't finalised", async () => {
        const server = startServer();
        const [player, mate] = await insertPlayers(2);
        const allianceId = await insertAlliance([player, mate]);
        const window = await insertWindow();
        const scored = { points: 30, alliance: { id: allianceId, points: 40 } };
        await score(player, window, { ...scored, world: { id: player.homeWorldId, points: 3 } });
        now = at(100 * DAY);
        await visit(server, player);
        const before = await progressRows(window.id);
        expect(before).toEqual({ progress: 1, claims: 3, alliancePoints: 1, worldPoints: 1 });

        const cleanup = new PruneService(
            pack,
            { now: () => now },
            new PgUnitOfWork(database),
            HISTORY_MS,
            60 * DAY
        );
        expect(await cleanup.prune(0)).toMatchObject({ eventProgress: 0, eventRankings: 0 });
        expect(await progressRows(window.id)).toEqual(before);

        // A pass finalises first, from all of it, and then deletes.
        expect(await server.maintenance.run(0)).toMatchObject({
            frozenWindows: 1,
            eventProgress: 1,
        });
        expect(await progressRows(window.id)).toEqual(NO_PROGRESS);
        await visit(server, mate);
        expect(await rewardsOf(mate)).toMatchObject([{ payload: { alliancePoints: 40 } }]);
    });

    it("keeps what a base did until claiming has been over for the margin", async () => {
        const server = startServer();
        const [player] = await insertPlayers(1);
        const window = await insertWindow();
        await score(player, window, { points: 30 });
        now = at(FROZEN_AT);
        expect(await server.freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });

        // The event is final and the player paid. Claiming ended ten minutes after it.
        now = addMilliseconds(at(4200), MARGIN_MS);
        await visit(server, player);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ eventProgress: 0 });

        now = addSeconds(now, 1);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ eventProgress: 1 });
    });

    it("keeps a window whose template left the pack until it is back and can pay", async () => {
        const without = startServer({
            pack: { ...pack, events: pack.events.filter(({ id }) => id !== "gather-sprint") },
        });
        const [player] = await insertPlayers(1);
        const allianceId = await insertAlliance([player]);
        const window = await insertWindow();
        await score(player, window, { points: 30, alliance: { id: allianceId, points: 40 } });

        now = at(100 * DAY);
        await visit(without, player);
        expect(await without.maintenance.run(0)).toMatchObject({
            frozenWindows: 0,
            eventProgress: 0,
        });

        const server = startServer();
        await server.maintenance.run(0);
        await visit(server, player);
        expect(await rewardsOf(player)).toMatchObject([
            { payload: { tiers: [0, 1], alliancePoints: 40, allianceTiers: [0] } },
        ]);
    });

    it("gives way to requests in progress, and the next pass does the rest", async () => {
        const limits = { connectionMs: 5000, queryMs: 10_000, lockMs: 200 };
        const server = startServer({
            unitOfWork: new PgUnitOfWork(connectForTest(databaseUrl), {
                ...limits,
                transactionMs: 15_000,
                longTransactionMs: 60_000,
                idleTransactionMs: 10_000,
            }),
        });
        const [player] = await insertPlayers(1);
        const window = await insertWindow();
        await score(player, window, { points: 30 });
        now = at(100 * DAY);
        await visit(server, player);
        const request = await holdLock("select pg_advisory_xact_lock_shared(4000000001)");

        expect(await server.maintenance.run(0)).toMatchObject({
            frozenWindows: 1,
            eventProgress: 0,
            eventRankings: 0,
        });
        expect(await progressRows(window.id)).toMatchObject({ progress: 1, claims: 2 });
        expect(await savedRanks(window.id)).toEqual({ personal: 1 });
        await request.release();

        expect(await server.maintenance.run(0)).toMatchObject({
            eventProgress: 1,
            eventRankings: 1,
            skippedSteps: 0,
        });
    });

    it("deletes more than one batch, once, with another server in the middle of it", async () => {
        const [one, other] = [startServer(), startServer()];
        const players = await insertPlayers(2500);
        const window = await insertWindow();
        await database.insert(schema.eventProgress).values(
            players.map(({ id, homeWorldId }) => ({
                baseId: id,
                worldId: homeWorldId,
                windowId: window.id,
                points: 1,
                reachedAt: at(60),
                delivered: true,
            }))
        );
        await database.execute("update bases set resources_at = resources_at + interval '1 day'");
        now = at(FROZEN_AT);
        expect(await one.freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });
        now = at(100 * DAY);

        // The other server has deleted 1,000 ranks but not committed yet.
        const unfinished = await holdLock(`
            with gone as (
                select ctid from event_rankings limit 1000
            ) delete from event_rankings where ctid in (select ctid from gone)
        `);
        expect(unfinished.rowCount).toBe(1000);
        expect(await one.maintenance.run(0)).toMatchObject({
            eventProgress: 2500,
            eventRankings: 1500,
        });
        expect(await resultsOf(window.id)).toMatchObject([{ rankings: "deleting" }]);
        await unfinished.release();

        const passes = await Promise.all([one.maintenance.run(0), other.maintenance.run(0)]);
        expect(passes[0].eventRankings + passes[1].eventRankings).toBe(1000);
        expect(await savedRanks(window.id)).toEqual({});
        expect(await resultsOf(window.id)).toMatchObject([{ rankings: "deleted" }]);
    });
});

/** The fixture pack without a template, as a pack that left it out by mistake. */
const without = (templateId: string): ContentPack => ({
    ...pack,
    events: pack.events.filter(({ id }) => id !== templateId),
});

/** Where the freeze cursor stands. */
const freezeCursor = async () => {
    const [row] = await query<{ at: string }>(
        "select frozen_through as at from event_freeze_cursor"
    );

    return row ? new Date(row.at) : null;
};

/** A daily schedule of `templateId` from `start`, and its first window. */
async function dailyWindow(server: Server, templateId: string): Promise<EventWindow> {
    const schedule = await server.events.createSchedule("operator", {
        templateId,
        anchorAt: start,
        periodSeconds: DAY,
        slots: [{ offsetSeconds: 0 }],
    });

    return {
        id: `${schedule.id}:${start.toISOString()}`,
        templateId,
        startsAt: start,
        endsAt: at(3600),
        createdAt: start,
        worldIds: null,
    };
}

describe("windows the cursor has passed", () => {
    it("are frozen by their saved end when a new pack shortens them (a)", async () => {
        const server = startServer();
        const [player] = await insertPlayers(1);
        const window = await dailyWindow(server, "gather-race");
        await score(player, window, { points: 5 });
        now = at(1800);
        await server.freezer.freezeDue();
        expect(await freezeCursor()).toEqual(addMilliseconds(at(1800), -DEFAULT_FREEZE_DELAY_MS));

        // The pack now ends it at 00:20, before the cursor.
        const shorter = startServer({ pack: withEvents({ durationSeconds: 1200 }) });
        now = at(FROZEN_AT + 60);
        expect(await shorter.freezer.freezeDue()).toMatchObject({ failedWindows: [] });

        expect(await resultsOf(window.id)).toMatchObject([{ endsAt: at(3600) }]);
        expect(await prizesOf(player)).toMatchObject([
            { sourceId: window.id, details: { rank: 1 } },
        ]);
    });

    it("wait for a template that leaves while they run, and are paid once it is back (b)", async () => {
        const server = startServer();
        const [player, leaver] = await insertPlayers(2);
        const allianceId = await insertAlliance([player, leaver]);
        const window = await dailyWindow(server, "gather-race");
        await score(player, window, { points: 5, alliance: { id: allianceId, points: 5 } });
        now = at(1800);
        await server.freezer.freezeDue();
        await query(`
            update alliance_memberships set left_at = '${at(3700).toISOString()}'
            where base_id = '${leaver.id}'
        `);

        // A pack without it runs on for 3 days, past the alliance cooldown, with cleanup and no
        // margin.
        const missing = startServer({ pack: without("gather-race") });
        for (const seconds of [2000, 7200, 3 * DAY]) {
            now = at(seconds);
            const pass = await missing.freezer.freezeDue({ sweep: true });
            expect(pass).toMatchObject({ frozenWindows: 0 });
            if (seconds > 3600) {
                expect(pass.missingTemplates).toEqual([
                    { windowId: window.id, templateId: "gather-race" },
                ]);
            }
        }
        await visit(missing, leaver);
        await missing.maintenance.run(0);
        expect(await resultsOf(window.id)).toEqual([]);
        expect(
            await query(`select 1 from alliance_memberships where base_id = '${leaver.id}'`)
        ).toHaveLength(1);

        // Back 3 days later, also for the next two days' windows, which nobody scored in.
        now = at(3 * DAY + 60);
        expect(await startServer().freezer.freezeDue()).toMatchObject({ frozenWindows: 3 });
        expect(await prizesOf(player)).toMatchObject([{ details: { rank: 1, allianceRank: 1 } }]);
        expect(await prizesOf(leaver)).toMatchObject([
            { details: { rank: null, allianceRank: 1 } },
        ]);
    });

    it("are frozen after a server a day ahead moved the cursor, also without points in a match (c)", async () => {
        const server = startServer();
        const [red] = await insertPlayers(1);
        const [blue] = await insertPlayers(1, await insertWorld());
        const early = await insertWindow("gather-race");
        await score(red, early, { points: 1 });

        // A day ahead, it freezes the running window early, and moves the cursor a day on.
        const ahead = startServer({ clock: { now: () => addSeconds(now, DAY) } });
        now = at(1800);
        expect(await ahead.freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });

        // Its clock is fixed. Later windows end before the cursor.
        const later = [
            await insertWindow("gather-race", at(7200)),
            await insertWindow("gather-race", at(7200)),
            await insertWindow("gather-race", at(7200)),
        ];
        await score(red, later[0], { points: 9, world: { id: red.homeWorldId, points: 9 } });
        const { id: matchId } = await server.worlds.createMatch("operator", {
            formatId: "weekly",
            worldIds: [red.homeWorldId, blue.homeWorldId],
            windowIds: later.map(({ id }) => id),
        });

        now = at(7200 + FROZEN_AT + 60);
        expect(await server.freezer.freezeDue()).toMatchObject({ frozenWindows: 3 });
        expect(await prizesOf(red)).toHaveLength(2);
        const { windows } = await server.worlds.matchStandings(matchId);
        expect(windows.map(({ final }) => final)).toEqual([true, true, true]);
        expect(windows[0]).toMatchObject({ winnerWorldId: red.homeWorldId });
    });

    it("are looked for once a minute, and idle passes write the cursor only once a minute", async () => {
        const server = startServer();
        now = at(600);
        expect(await server.freezer.freezeDue()).toMatchObject({ swept: true });
        const first = await freezeCursor();
        for (const seconds of [5, 10, 15, 59]) {
            now = at(600 + seconds);
            expect(await server.freezer.freezeDue()).toMatchObject({ swept: false });
            expect(await freezeCursor()).toEqual(first);
        }
        now = at(660);
        expect(await server.freezer.freezeDue()).toMatchObject({ swept: true });
        expect(await freezeCursor()).toEqual(addMilliseconds(at(660), -DEFAULT_FREEZE_DELAY_MS));
    });
});

describe("a window whose template is missing", () => {
    it("isn't frozen when it starts on a server without it, and is paid after it is back", async () => {
        const server = startServer();
        const [player] = await insertPlayers(1);
        const window = await dailyWindow(server, "gather-race");

        now = at(60);
        const missing = startServer({ pack: without("gather-race") });
        expect(await missing.freezer.freezeDue()).toMatchObject({ frozenWindows: 0 });
        expect(await resultsOf(window.id)).toEqual([]);

        now = at(600);
        await score(player, window, { points: 5 });
        now = at(FROZEN_AT + 60);
        expect(await server.freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });
        expect(await leaderboardOf(server, player, window)).toMatchObject({
            final: true,
            entries: [{ id: player.id, points: 5 }],
        });
        expect(await prizesOf(player)).toHaveLength(1);
    });

    it("waits when it is missing at the end, without holding up other windows", async () => {
        const [player] = await insertPlayers(1);
        const race = await insertWindow("gather-race");
        const sprint = await insertWindow("gather-sprint");
        await score(player, race, { points: 5 });
        await score(player, sprint, { points: 5 });

        now = at(FROZEN_AT + 60);
        const missing = startServer({ pack: without("gather-race") });
        expect(await missing.freezer.freezeDue()).toMatchObject({
            frozenWindows: 1,
            missingTemplates: [{ windowId: race.id, templateId: "gather-race" }],
        });
        expect(await resultsOf(sprint.id)).toHaveLength(1);
        expect(await resultsOf(race.id)).toEqual([]);

        now = at(2 * DAY);
        expect(await startServer().freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });
        expect(await prizesOf(player)).toMatchObject([{ sourceId: race.id }]);
    });

    it("is frozen once in a rolling deploy, by the server whose pack has it", async () => {
        const [player] = await insertPlayers(1);
        const window = await insertWindow("gather-race");
        await score(player, window, { points: 5 });
        const [missing, server] = [startServer({ pack: without("gather-race") }), startServer()];

        now = at(FROZEN_AT + 60);
        const passes = await Promise.all([missing.freezer.freezeDue(), server.freezer.freezeDue()]);

        expect(passes.map((pass) => pass.frozenWindows)).toEqual([0, 1]);
        expect(await savedRanks(window.id)).toEqual({ personal: 1 });
        expect(await prizesOf(player)).toHaveLength(1);
    });

    it("keeps the stints of an alliance whose first points in it come at the freeze", async () => {
        const [rival, worker, leaver] = await insertPlayers(3);
        const other = await insertAlliance([rival]);
        await insertAlliance([worker, leaver]);
        const window = await insertWindow("gather-race");
        await score(rival, window, { points: 5, alliance: { id: other, points: 5 } });
        // A build that finished before the end, in a base nobody has loaded since it began.
        await database.insert(schema.queueJobs).values({
            baseId: worker.id,
            kind: "build",
            position: 0,
            target: "storehouse",
            amount: 1,
            startedAt: at(60),
            endsAt: at(3599),
        });
        await query(`
            update alliance_memberships set left_at = '${at(3700).toISOString()}'
            where base_id = '${leaver.id}'
        `);

        // Past the alliance cooldown, without the template, with cleanup and no margin.
        const missing = startServer({ pack: without("gather-race") });
        now = at(3 * DAY);
        await visit(missing, leaver);
        expect(await missing.maintenance.run(0)).toMatchObject({
            frozenWindows: 0,
            memberships: 0,
        });

        // Back, scoring the build: the worker's alliance gets its first points at the freeze.
        const scoring = withEvents({
            rules: [{ on: "building.upgraded", where: {}, points: 7, scopes: {} }],
        });
        now = at(3 * DAY + 60);
        expect(await startServer({ pack: scoring }).freezer.freezeDue()).toMatchObject({
            frozenWindows: 1,
        });
        expect(await prizesOf(leaver)).toMatchObject([
            { details: { rank: null, allianceRank: 1, alliancePoints: 7 } },
        ]);
    });

    it("keeps a season that counts it from closing until it is back", async () => {
        const [red] = await insertPlayers(1);
        const [blue] = await insertPlayers(1, await insertWorld());
        const windows = [
            await insertWindow("gather-race"),
            await insertWindow("gather-sprint"),
            await insertWindow("gather-sprint"),
        ];
        await score(red, windows[0], { points: 1, world: { id: red.homeWorldId, points: 1 } });
        const server = startServer();
        const match = await server.worlds.createMatch("operator", {
            formatId: "weekly",
            worldIds: [red.homeWorldId, blue.homeWorldId],
            windowIds: windows.map(({ id }) => id),
        });
        const season = await server.worlds.createSeason("operator", {
            tiers: [[red.homeWorldId, blue.homeWorldId]],
            promote: 0,
            demote: 0,
            matchIds: [match.id],
            phases: [{ name: "ranked", startsAt: start, endsAt: at(DAY), ranked: true }],
        });

        now = at(2 * DAY);
        const missing = startServer({ pack: without("gather-race") });
        await expect(missing.worlds.closeSeason("operator", season.id)).rejects.toMatchObject({
            code: "CONFLICT",
        });
        const closed = await server.worlds.closeSeason("operator", season.id);
        expect(closed.standings).toEqual([
            [
                { worldId: red.homeWorldId, victoryPoints: 1 },
                { worldId: blue.homeWorldId, victoryPoints: 0 },
            ],
        ]);
    });
});

/** A pack whose templates score a finished build. */
const buildScoring = withEvents({
    rules: [{ on: "building.upgraded", where: {}, points: 7, scopes: {} }],
});

/**
 * Two members of one alliance: one with a build that finishes before the end of an hour from
 * `start`, in a base nobody has loaded since, and one who leaves after that end.
 */
async function insertMembers() {
    const [worker, leaver] = await insertPlayers(2);
    await insertAlliance([worker, leaver]);
    await database.insert(schema.queueJobs).values({
        baseId: worker.id,
        kind: "build",
        position: 0,
        target: "storehouse",
        amount: 1,
        startedAt: at(60),
        endsAt: at(3599),
    });
    await query(`
        update alliance_memberships set left_at = '${at(3700).toISOString()}'
        where base_id = '${leaver.id}'
    `);

    return { worker, leaver };
}

const stintsOf = async ({ id }: Player) =>
    (await query(`select 1 from alliance_memberships where base_id = '${id}'`)).length;

const passedWindows = async () =>
    (
        await query<{ kind: string; sourceId: string; since: string; through: string }>(`
            select kind, source_id as "sourceId", since, through from event_passed_windows
            order by since
        `)
    ).map((row) => ({ ...row, since: new Date(row.since), through: new Date(row.through) }));

const scheduleOf = (window: EventWindow) => scheduleIdOf(window.id)!;

/** A server whose freeze calls `name` of the event repository through `wrap`. */
function startWrapped(
    changes: Partial<ServiceDependencies>,
    name: "notePassed" | "notePassedLookedAt" | "advanceFrozenThrough",
    wrap: (call: () => unknown) => Promise<unknown>
) {
    class Wrapped extends PgUnitOfWork {
        override run<T>(work: Work<T>): Promise<T> {
            return super.run((repositories) => {
                const events = new Proxy(repositories.events, {
                    get(target, key) {
                        const value: unknown = Reflect.get(target, key);
                        if (typeof value !== "function") {
                            return value;
                        }
                        const bound = (...args: Array<unknown>): unknown =>
                            Reflect.apply(value, target, args);

                        return key === name
                            ? (...args: Array<unknown>) => wrap(() => bound(...args))
                            : bound;
                    },
                });

                return work({ ...repositories, events });
            });
        }
    }

    return startServer({ unitOfWork: new Wrapped(connectForTest(databaseUrl)), ...changes });
}

describe("a window passed without its template and without points", () => {
    it.each([
        { what: "a one-off window", create: () => insertWindow("gather-race"), frozen: 1 },
        {
            what: "a schedule's window",
            create: () => dailyWindow(startServer(), "gather-race"),
            // Also the next two days' windows, which nobody scores in.
            frozen: 3,
        },
    ])("pays a member who left after the end of $what, with cleanup in between", async (test) => {
        const { leaver } = await insertMembers();
        const window = await test.create();

        // Past the alliance cooldown, without the template, with cleanup and no margin.
        const missing = startServer({ pack: without("gather-race") });
        now = at(3 * DAY);
        await visit(missing, leaver);
        expect(await missing.maintenance.run(0)).toMatchObject({
            frozenWindows: 0,
            memberships: 0,
        });
        expect(await stintsOf(leaver)).toBe(1);

        // Back, buildScoring the build: the alliance gets its first points at the freeze.
        now = at(3 * DAY + 60);
        const back = startServer({ pack: buildScoring });
        expect(await back.freezer.freezeDue()).toMatchObject({
            frozenWindows: test.frozen,
            failedWindows: [],
        });
        expect(await prizesOf(leaver)).toMatchObject([
            { sourceId: window.id, details: { rank: null, allianceRank: 1, alliancePoints: 7 } },
        ]);
        expect(await passedWindows()).toEqual([]);
        expect(await back.maintenance.run(0)).toMatchObject({ frozenWindows: 0, memberships: 1 });
        expect(await stintsOf(leaver)).toBe(0);
    });

    it("pays a member who left while it ran, also when it comes back shorter", async () => {
        const [worker, leaver] = await insertPlayers(2);
        await insertAlliance([worker, leaver]);
        await database.insert(schema.queueJobs).values({
            baseId: worker.id,
            kind: "build",
            position: 0,
            target: "storehouse",
            amount: 1,
            startedAt: at(60),
            endsAt: at(1100),
        });
        await query(`
            update alliance_memberships set left_at = '${at(1500).toISOString()}'
            where base_id = '${leaver.id}'
        `);
        const server = startServer();
        const window = await dailyWindow(server, "gather-race");
        now = at(1800);
        await server.freezer.freezeDue();

        // It leaves while the window runs, and the cursor passes where the stint ended.
        const missing = startServer({ pack: without("gather-race") });
        now = at(2400);
        await missing.freezer.freezeDue();
        now = at(3 * DAY);
        await visit(missing, leaver);
        expect(await missing.maintenance.run(0)).toMatchObject({ memberships: 0 });
        expect(await stintsOf(leaver)).toBe(1);

        // Back, 20 minutes long: the window ended before the cursor that passed it.
        const shorter = withEvents({
            durationSeconds: 1200,
            rules: [{ on: "building.upgraded", where: {}, points: 7, scopes: {} }],
        });
        now = at(3 * DAY + 60);
        await startServer({ pack: shorter }).maintenance.run(0);
        expect(await resultsOf(window.id)).toMatchObject([{ endsAt: at(1200) }]);
        expect(await prizesOf(leaver)).toMatchObject([
            { sourceId: window.id, details: { rank: null, allianceRank: 1, alliancePoints: 7 } },
        ]);
        expect(await passedWindows()).toEqual([]);
    });

    it("is frozen once by two servers at once, one of them without its template", async () => {
        const { leaver } = await insertMembers();
        const window = await dailyWindow(startServer(), "gather-race");
        now = at(DAY);
        await startServer({ pack: without("gather-race") }).freezer.freezeDue();

        now = at(2 * DAY);
        const servers = [
            startServer({ pack: without("gather-race") }),
            startServer({ pack: buildScoring }),
            startServer({ pack: buildScoring }),
        ];
        const passes = await Promise.all(servers.map(({ freezer }) => freezer.freezeDue()));

        // Today's and yesterday's windows.
        expect(passes[0].frozenWindows).toBe(0);
        expect(passes.reduce((total, pass) => total + pass.frozenWindows, 0)).toBe(2);
        expect(await resultsOf(window.id)).toHaveLength(1);
        expect(await prizesOf(leaver)).toMatchObject([{ sourceId: window.id }]);
        // A record the server without it wrote meanwhile goes with the next look.
        now = at(2 * DAY + 60);
        await servers[1].freezer.freezeDue();
        expect(await passedWindows()).toEqual([]);
    });

    it("keeps what a server without its template passes while another looks", async () => {
        const window = await dailyWindow(startServer(), "gather-race");
        now = at(2 * DAY);
        await startServer({ pack: without("gather-race") }).freezer.freezeDue();
        const [first] = await passedWindows();
        expect(first).toMatchObject({ kind: "schedule", sourceId: scheduleOf(window) });

        // A day later it passes today's window too, and stops before it commits.
        let noted!: () => void;
        const isNoted = new Promise<void>((resolve) => (noted = resolve));
        let commit!: () => void;
        const committing = new Promise<void>((resolve) => (commit = resolve));
        const paused = startWrapped(
            { pack: without("gather-race") },
            "advanceFrozenThrough",
            async (call) => {
                noted();
                await committing;
                await call();
            }
        );
        now = at(3 * DAY);
        const pausedPass = paused.freezer.freezeDue();
        await isNoted;

        // Meanwhile a server with it, whose clock is still before the end of today's window,
        // freezes what it can see of the record, and waits for the record's row.
        const behind = startServer({ clock: { now: () => at(2 * DAY + 1800) } });
        const behindPass = behind.freezer.freezeDue();
        await expect
            .poll(async () => {
                const [row] = await query<{ count: number }>(`
                    select count(*)::int as count from pg_stat_activity
                    where datname = current_database() and wait_event_type = 'Lock'
                        and query like '%event_passed_windows%'
                `);
                return row.count;
            }, WAIT)
            .toBe(1);
        commit();
        await pausedPass;
        expect(await behindPass).toMatchObject({ frozenWindows: 2 });

        // Today's window is still remembered, and is frozen once its end has passed.
        expect(await passedWindows()).toMatchObject([
            { since: first.through, through: await freezeCursor() },
        ]);
        now = at(3 * DAY + 60);
        expect(await startServer().freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });
        expect(await resultsOf(`${scheduleOf(window)}:${at(2 * DAY).toISOString()}`)).toHaveLength(
            1
        );
        expect(await passedWindows()).toEqual([]);
    });

    it("loses nothing when a server stops between its steps", async () => {
        const { leaver } = await insertMembers();
        const window = await dailyWindow(startServer(), "gather-race");

        // Without it, the pass fails as it notes what it passes: the cursor stays.
        now = at(3 * DAY);
        const failing = startWrapped({ pack: without("gather-race") }, "notePassed", () =>
            Promise.reject(new Error("stopped"))
        );
        await expect(failing.freezer.freezeDue()).rejects.toThrow("stopped");
        expect(await freezeCursor()).toBeNull();
        await visit(failing, leaver);
        await startServer({ pack: without("gather-race") }).maintenance.run(0);
        expect(await stintsOf(leaver)).toBe(1);

        // With it, the pass freezes and fails before it notes so.
        now = at(3 * DAY + 60);
        const stopping = startWrapped({ pack: buildScoring }, "notePassedLookedAt", () =>
            Promise.reject(new Error("stopped"))
        );
        await expect(stopping.freezer.freezeDue()).rejects.toThrow("stopped");
        expect(await resultsOf(window.id)).toHaveLength(1);
        expect(await passedWindows()).toHaveLength(1);

        now = at(3 * DAY + 120);
        expect(await startServer({ pack: buildScoring }).maintenance.run(0)).toMatchObject({
            frozenWindows: 0,
            memberships: 1,
        });
        expect(await passedWindows()).toEqual([]);
        expect(await prizesOf(leaver)).toMatchObject([
            { sourceId: window.id, details: { allianceRank: 1, alliancePoints: 7 } },
        ]);
    });

    it("leaves nothing behind for events stopped or cancelled before their template left", async () => {
        const { leaver } = await insertMembers();
        const server = startServer();
        const window = await dailyWindow(server, "gather-race");
        const oneOff = await insertWindow("gather-race");
        const cancelled = await insertWindow("gather-race", at(2 * DAY));
        await server.events.deleteWindow("operator", cancelled.id);

        now = at(DAY + 1800);
        await server.events.stopSchedule("operator", scheduleOf(window));
        now = at(DAY + FROZEN_AT + 60);
        expect(await server.maintenance.run(0)).toMatchObject({ frozenWindows: 3 });
        expect((await resultsOf(oneOff.id)).length + (await resultsOf(window.id)).length).toBe(2);

        now = at(3 * DAY);
        const missing = startServer({ pack: without("gather-race") });
        await visit(missing, leaver);
        expect(await missing.maintenance.run(0)).toMatchObject({ memberships: 1 });
        expect(await passedWindows()).toEqual([]);
        expect(await stintsOf(leaver)).toBe(0);
    });

    it("reads the results of a stopped schedule's old windows once", async () => {
        const server = startServer();
        const window = await dailyWindow(server, "gather-race");
        const scheduleId = scheduleOf(window);
        await query(`
            update event_schedules set period_seconds = 3600, until_at = '${at(100 * DAY).toISOString()}'
            where id = '${scheduleId}'
        `);
        // 2,400 hourly windows, all frozen while the pack had their template.
        await query(`
            insert into event_results (window_id, template_id, starts_at, ends_at, created_at,
                claim_ends_at, finalized_at)
            select '${scheduleId}:' || to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'gather-race', at, at + interval '1 hour', at, at + interval '2 hours', at
            from generate_series(timestamptz '${start.toISOString()}',
                timestamptz '${at(100 * DAY - 3600).toISOString()}', interval '1 hour') as at
        `);
        await query(`
            insert into event_freeze_cursor (id, frozen_through)
            values (1, '${at(100 * DAY + 3600).toISOString()}')
        `);

        const counting = new CountingUnitOfWork(connectForTest(databaseUrl));
        const missing = startServer({ pack: without("gather-race"), unitOfWork: counting });
        now = at(101 * DAY);
        await missing.freezer.freezeDue();
        expect(counting.rowsRead.event_results).toBeGreaterThanOrEqual(2400);
        expect(await passedWindows()).toEqual([]);

        now = at(101 * DAY + 60);
        await missing.freezer.freezeDue();
        expect(counting.rowsRead.event_results).toBeLessThan(10);
        expect(await passedWindows()).toEqual([]);
    });
});

describe("freezing", () => {
    it("freezes a window once and makes its prizes once, with two servers at it at once", async () => {
        const [one, other] = [startServer(), startServer()];
        const [first, second] = await insertPlayers(2);
        const window = await insertWindow("gather-race");
        await score(first, window, { points: 20 });
        await score(second, window, { points: 10 });
        now = at(3 * DAY);

        // Both wait for the window's lock, as they would behind a refund of points in it.
        const refund = await holdLock(windowLock(window));
        const passes = [one.freezer.freezeDue(), other.freezer.freezeDue()];
        await expectSessions(database, "wait_event_type = 'Lock'", 2);
        expect(await resultsOf(window.id)).toEqual([]);
        await refund.release();

        const frozen = (await Promise.all(passes)).map((pass) => pass.frozenWindows);
        expect(frozen.toSorted((left, right) => left - right)).toEqual([0, 1]);
        expect(await savedRanks(window.id)).toEqual({ personal: 2 });
        expect(await prizesOf(first)).toHaveLength(1);
        expect(await prizesOf(second)).toHaveLength(1);
    });

    it("freezes 1,000 winners while every base is locked, and locks none", async () => {
        const ranked = withEvents({
            rankRewards: {
                personal: [{ from: 1, to: 1000, reward: { resources: { alpha: 1 }, items: {} } }],
                alliance: [],
            },
        });
        const server = startServer({ pack: ranked });
        const players = await insertPlayers(1000);
        const window = await insertWindow("gather-race");
        await database.insert(schema.eventProgress).values(
            players.map(({ id, homeWorldId }, index) => ({
                baseId: id,
                worldId: homeWorldId,
                windowId: window.id,
                points: index + 1,
                reachedAt: at(60),
                delivered: false,
            }))
        );
        now = at(3 * DAY);

        // Every player is in the middle of a request.
        const requests = await holdLock("select id from bases for update");
        expect(requests.rowCount).toBe(1000);
        const started = performance.now();
        const pass = await server.freezer.freezeDue();
        const seconds = (performance.now() - started) / 1000;
        await requests.release();

        expect(pass).toMatchObject({ frozenWindows: 1, failedWindows: [] });
        expect(await savedRanks(window.id)).toEqual({ personal: 1000 });
        const [{ count }] = await query<{ count: number }>(
            `select count(*)::int as count from prizes where source_id = '${window.id}'`
        );
        expect(count).toBe(1000);
        // Well under the ordinary limit of a transaction; the pass took about 0.1 s here.
        expect(seconds).toBeLessThan(10);
    });

    it("freezes on time with nobody reading, also windows that ended while it was down", async () => {
        const server = startServer();
        const [player] = await insertPlayers(1);
        await server.events.createSchedule("operator", {
            templateId: "gather-race",
            anchorAt: start,
            periodSeconds: 3600,
            slots: [{ offsetSeconds: 0 }],
        });
        // The first pass: nothing has ended yet.
        expect(await server.freezer.freezeDue()).toMatchObject({ frozenWindows: 0 });
        const lastId = `${(await server.events.listSchedules())[0].id}:${at(0).toISOString()}`;
        await score(
            player,
            {
                id: lastId,
                templateId: "gather-race",
                startsAt: start,
                endsAt: at(3600),
                createdAt: start,
            },
            { points: 5 }
        );

        // Down for 8 days, longer than any limit there was.
        now = at(8 * DAY + 3600);
        const pass = await server.freezer.freezeDue();

        // gather-race settles for a minute, so the last window isn't due yet.
        expect(pass).toMatchObject({ frozenWindows: 8 * 24, failedWindows: [] });
        expect(await prizesOf(player)).toMatchObject([{ sourceId: lastId, details: { rank: 1 } }]);
        expect(await server.freezer.freezeDue()).toMatchObject({ frozenWindows: 0 });
        now = at(8 * DAY + 2 * 3600);
        expect(await server.freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });
    });

    it("counts work that lands before the end for a player who is away", async () => {
        const server = startServer();
        const [away, rival] = await insertPlayers(2);
        const window = await insertWindow("gather-race");
        await score(rival, window, { points: 1 });
        // A build finished just before the end; nobody has loaded the base since it began.
        await database.insert(schema.queueJobs).values({
            baseId: away.id,
            kind: "build",
            position: 0,
            target: "storehouse",
            amount: 1,
            startedAt: at(60),
            endsAt: at(3599),
        });
        const scoring = withEvents({
            rules: [{ on: "building.upgraded", where: {}, points: 5, scopes: {} }],
        });

        now = at(3 * DAY);
        expect(await startServer({ pack: scoring }).freezer.freezeDue()).toMatchObject({
            frozenWindows: 1,
        });

        expect(await leaderboardOf(server, away, window)).toMatchObject({
            final: true,
            entries: [
                { id: away.id, points: 5 },
                { id: rival.id, points: 1 },
            ],
        });
        expect(await prizesOf(away)).toMatchObject([{ details: { rank: 1, points: 5 } }]);
    });

    it("waits for a base that can't be settled, alone, and goes on without it after the limit", async () => {
        const quick = { connectionMs: 5000, queryMs: 10_000, lockMs: 200, transactionMs: 15_000 };
        const limits = { ...quick, longTransactionMs: 60_000, idleTransactionMs: 10_000 };
        const server = startServer({
            unitOfWork: new PgUnitOfWork(connectForTest(databaseUrl), limits),
        });
        const [stuck, busy, rival] = await insertPlayers(3);
        const late = await insertWindow("gather-race");
        const early = await insertWindow("gather-race", at(-1800));
        for (const window of [late, early]) {
            await score(rival, window, { points: 1 });
        }
        // Both have a build that finished before the late window's end; only the busy base's
        // began before the early window's.
        const build = { kind: "build", position: 0, target: "storehouse", amount: 1 } as const;
        await database.insert(schema.queueJobs).values([
            { ...build, baseId: stuck.id, startedAt: at(1900), endsAt: at(2000) },
            { ...build, baseId: busy.id, startedAt: at(60), endsAt: at(2000) },
        ]);
        const scoring = withEvents({
            rules: [{ on: "building.upgraded", where: {}, points: 5, scopes: {} }],
        });
        const freezer = startServer({
            pack: scoring,
            unitOfWork: new PgUnitOfWork(connectForTest(databaseUrl), limits),
        }).freezer;
        now = at(3 * DAY);

        const held = await holdLock(`select id from bases where id = '${stuck.id}' for update`);
        const first = await freezer.freezeDue();
        expect(first).toMatchObject({
            frozenWindows: 1,
            waitingWindows: 1,
            newFailures: [{ windowId: late.id, baseId: stuck.id }],
            skippedBases: [],
        });
        expect(await resultsOf(early.id)).toHaveLength(1);
        expect(await resultsOf(late.id)).toEqual([]);
        // A failure is reported when it starts, not on every pass.
        now = addSeconds(now, 599);
        expect(await freezer.freezeDue()).toMatchObject({ waitingWindows: 1, newFailures: [] });

        now = addSeconds(now, 1);
        expect(await freezer.freezeDue()).toMatchObject({
            frozenWindows: 1,
            skippedBases: [{ windowId: late.id, baseIds: [stuck.id] }],
        });
        await held.release();
        // The busy base was settled and counted; the stuck one with what it had saved.
        expect(await leaderboardOf(server, rival, late)).toMatchObject({
            final: true,
            entries: [
                { id: busy.id, points: 5 },
                { id: rival.id, points: 1 },
            ],
        });
        expect(await query("select * from event_settle_failures")).toEqual([]);
    });

    it("makes one prize of personal and alliance rewards, for the members at the end", async () => {
        // Refunds may come for a month, so the freeze waits that long.
        const server = startServer({ pack: withEvents({ settleSeconds: 30 * DAY }) });
        const [scorer, leaver, joiner] = await insertPlayers(3);
        const allianceId = await insertAlliance([scorer, leaver]);
        const window = await insertWindow("gather-race");
        await score(scorer, window, { points: 20, alliance: { id: allianceId, points: 20 } });
        await query(`
            update alliance_memberships set left_at = '${at(3700).toISOString()}'
            where base_id = '${leaver.id}'
        `);
        await database
            .insert(schema.allianceMemberships)
            .values({ baseId: joiner.id, allianceId, joinedAt: at(3700) });
        const stints = async () =>
            (await query(`select 1 from alliance_memberships where base_id = '${leaver.id}'`))
                .length;

        // Cleanup keeps the leaver's stint for the freeze, however old it gets.
        now = at(20 * DAY);
        await visit(server, leaver);
        expect(await server.maintenance.run(0)).toMatchObject({ frozenWindows: 0 });
        expect(await stints()).toBe(1);

        now = at(31 * DAY);
        expect(await server.maintenance.run(0)).toMatchObject({ frozenWindows: 1, memberships: 1 });
        expect(await stints()).toBe(0);
        expect(await prizesOf(scorer)).toMatchObject([
            {
                details: { rank: 1, allianceId, allianceRank: 1, alliancePoints: 20 },
                reward: { resources: { alpha: 100 }, items: { "crate-alpha": 1 } },
            },
        ]);
        expect(await prizesOf(leaver)).toMatchObject([
            { details: { rank: null, allianceRank: 1 }, reward: { items: { "crate-alpha": 1 } } },
        ]);
        expect(await prizesOf(joiner)).toEqual([]);
    });

    it("keeps a prize as it was won when the pack changes, and lets it expire as the pack said", async () => {
        const expiring = startServer({ pack: withEvents({ prizeExpiresDays: 2 }) });
        const [player] = await insertPlayers(1);
        const window = await insertWindow("gather-race");
        await score(player, window, { points: 20 });
        now = at(DAY);
        await expiring.freezer.freezeDue();

        const changed = startServer({
            pack: withEvents({ rankRewards: { personal: [], alliance: [] }, prizeExpiresDays: 1 }),
        });
        const listed = await changed.prizes.listPrizes(player.accountId, player.id);
        expect(listed.prizes).toMatchObject([
            {
                reward: { resources: { alpha: 100 }, items: {} },
                expiresAt: at(3 * DAY).toISOString(),
            },
        ]);
        now = at(3 * DAY);
        expect(await changed.prizes.listPrizes(player.accountId, player.id)).toMatchObject({
            prizes: [],
            unclaimed: 0,
        });
    });

    it("lets a refund and a freeze of the same window come one after the other", async () => {
        const packDir = await copyFixturePack();
        onTestFinished(() => rm(packDir, { recursive: true, force: true }));
        await writeFile(
            join(packDir, "products.json"),
            JSON.stringify([{ id: "pack", reward: { resources: { alpha: 5 } } }])
        );
        await writeFile(
            join(packDir, "events.json"),
            JSON.stringify([
                {
                    id: "gather-sprint",
                    durationSeconds: 3600,
                    rules: [{ on: "receipt.granted", points: 20 }],
                    rankRewards: {
                        personal: [{ from: 1, to: 1, reward: { resources: { beta: 1 } } }],
                    },
                },
            ])
        );
        const receipts = new FakeReceiptProvider();
        const dependencies = {
            pack: loadContentPack(packDir),
            receiptProviders: new Map([["fake", receipts]]),
        };
        const refunder = startServer(dependencies);
        // Another server, which hasn't heard of the refund: it can freeze before it.
        const freezer = startServer({ pack: dependencies.pack });

        for (const refundFirst of [true, false]) {
            const [player] = await insertPlayers(1);
            const window = await insertWindow("gather-sprint", at(refundFirst ? 0 : 7200));
            now = addSeconds(window.startsAt, 60);
            await refunder.receipts.grant(player.accountId, player.id, {
                provider: "fake",
                receipt: { transactionId: window.id, productId: "pack" },
            });
            now = addSeconds(window.endsAt, 60);
            receipts.void(window.id, now);

            // Whichever gets the work lock first takes the window's lock after it.
            const held = await holdLock(windowLock(window));
            const first = refundFirst
                ? refunder.maintenance.run(MARGIN_MS)
                : freezer.freezer.freezeDue();
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            const statusOf = async () =>
                (
                    await query<{ status: string }>(
                        `select status from receipts where transaction_id = '${window.id}'`
                    )
                )[0].status;
            // The refund waits for the window, not only the freeze.
            expect(await statusOf()).toBe("granted");
            const second = refundFirst
                ? freezer.freezer.freezeDue()
                : refunder.maintenance.run(MARGIN_MS);
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            await held.release();
            await Promise.all([first, second]);

            const board = await leaderboardOf(freezer, player, window);
            expect(board.final).toBe(true);
            // A refund first takes the points away; a freeze first keeps them, and the prize.
            expect(board.entries).toEqual(
                refundFirst ? [] : [{ rank: 1, id: player.id, points: 20 }]
            );
            expect(await prizesOf(player)).toHaveLength(refundFirst ? 0 : 1);
            expect(await statusOf()).toBe("voided");
        }
    });

    it("keeps a scheduled window's end for every base when a new pack makes it longer", async () => {
        const server = startServer();
        const [scorer, other] = await insertPlayers(2);
        const schedule = await server.events.createSchedule("operator", {
            templateId: "gather-sprint",
            anchorAt: start,
            periodSeconds: DAY,
            slots: [{ offsetSeconds: 0 }],
        });
        const id = `${schedule.id}:${start.toISOString()}`;
        const window = { ...(await insertWindow()), id };
        const changed = startServer({ pack: withEvents({ durationSeconds: 7200 }) });
        const endFor = async (player: Player) =>
            (await changed.events.getBaseEvents(player.accountId, player.id)).find(
                ({ eventId }) => eventId === id
            )?.endsAt;

        // Nobody has points yet, so the new length applies.
        now = at(1800);
        expect(await endFor(other)).toBe(at(7200).toISOString());
        await score(scorer, window, { points: 5 });
        expect(await endFor(other)).toBe(at(3600).toISOString());
        expect(await endFor(scorer)).toBe(at(3600).toISOString());

        // Frozen by the end its points were saved with, not the pack's later one.
        now = at(FROZEN_AT);
        // With the one-off window the test made its id from.
        expect(await changed.freezer.freezeDue()).toMatchObject({ frozenWindows: 2 });
        expect(await leaderboardOf(changed, other, window)).toMatchObject({ final: true });
        expect(await resultsOf(id)).toMatchObject([
            { templateId: "gather-sprint", startsAt: start, endsAt: at(3600) },
        ]);
    });

    it("pays nobody twice when a new pack lets players claim for longer", async () => {
        const server = startServer();
        const [player] = await insertPlayers(1);
        const allianceId = await insertAlliance([player]);
        const window = await insertWindow();
        await score(player, window, { points: 30, alliance: { id: allianceId, points: 70 } });
        now = at(3 * DAY);
        await visit(server, player);
        await server.maintenance.run(MARGIN_MS);
        expect(await progressRows(window.id)).toEqual(NO_PROGRESS);

        const longer = startServer({ pack: withEvents({ claimSeconds: 50 * DAY }) });
        await expect(claim(longer, player, window, "alliance")).rejects.toThrow("EVENT_CLOSED");
        now = at(60 * DAY);
        await visit(longer, player);

        expect(await rewardsOf(player)).toHaveLength(1);
    });
});

describe("a refund", () => {
    it("takes points and tiers back until the window is frozen, then cleanup takes the rest", async () => {
        const packDir = await copyFixturePack();
        onTestFinished(() => rm(packDir, { recursive: true, force: true }));
        await writeFile(
            join(packDir, "products.json"),
            JSON.stringify([{ id: "pack", reward: { resources: { alpha: 5 } } }])
        );
        await writeFile(
            join(packDir, "events.json"),
            JSON.stringify([
                {
                    id: "gather-sprint",
                    durationSeconds: 3600,
                    claimSeconds: 600,
                    // As for any ranking of spending: refunds have time to arrive.
                    settleSeconds: 2 * 3600,
                    rules: [{ on: "receipt.granted", points: 20 }],
                    tiers: [{ points: 10, reward: { resources: { beta: 7 } } }],
                },
            ])
        );
        const receipts = new FakeReceiptProvider();
        const server = startServer({
            pack: loadContentPack(packDir),
            receiptProviders: new Map([["fake", receipts]]),
        });
        const [player, early, rival] = await insertPlayers(3);
        const window = await insertWindow();
        await score(rival, window, { points: 10 });
        now = at(60);
        const buy = ({ accountId, id }: Player, transactionId: string) =>
            server.receipts.grant(accountId, id, {
                provider: "fake",
                receipt: { transactionId, productId: "pack" },
            });
        await buy(player, "order");
        await buy(early, "early order");
        const beta = async () =>
            (await server.bases.getBase(player.accountId, player.id)).resources.beta?.amount;

        // One refund comes while the event runs, and leaves a row without points.
        now = at(1800);
        receipts.void("early order", now);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ refundedReceipts: 1 });

        // Claiming is over and the tier delivered, but not for as long as the margin.
        now = at(2 * 3600);
        await visit(server, early);
        await visit(server, player);
        expect(await rewardsOf(player)).toMatchObject([{ payload: { points: 20, tiers: [0] } }]);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ frozenWindows: 0 });
        expect(await beta()).toBe(7);
        receipts.void("order", now);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ refundedReceipts: 1 });
        expect(await beta()).toBe(0);

        now = at(2 * DAY);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
            frozenWindows: 1,
            eventProgress: 2,
        });
        const board = await leaderboardOf(server, player, window);
        expect(board).toMatchObject({ entries: [{ id: rival.id, points: 10 }], me: null });
    });
});

type Page = LeaderboardView & { error?: string; message?: string };

/** A page of the leaderboard as the player's client asks for it. */
async function getPage(
    player: Player,
    window: EventWindow,
    request: Record<string, string | undefined>
) {
    const server = startServer();
    const api = buildApi(server, TEST_API);
    const { accessToken } = await server.sessions.start(player.accountId);
    const answer = await api.inject({
        method: "GET",
        url: `/events/${window.id}/leaderboard`,
        query: Object.fromEntries(
            Object.entries({
                worldId: player.homeWorldId,
                baseId: player.id,
                ...request,
            }).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]]))
        ),
        headers: { authorization: `Bearer ${accessToken}` },
    });
    await api.close();

    return { status: answer.statusCode, page: answer.json<Page>() };
}

/**
 * Follows `next` from the first page. `between` runs after each page, with its number. `request` is
 * what every page asks for, the personal ranking of the player's world by default.
 */
async function readPages(
    player: Player,
    window: EventWindow,
    between: (page: number) => Promise<unknown> = async () => {},
    request: Record<string, string> = {}
): Promise<Array<Page>> {
    const pages: Array<Page> = [];
    let after: Record<string, string> = {};
    while (true) {
        const { status, page } = await getPage(player, window, { ...request, ...after });
        expect(status).toBe(200);
        pages.push(page);
        await between(pages.length);
        if (page.next === null) {
            return pages;
        }
        after = { after: page.next };
    }
}

/** 120 players with few different scores, in the order they rank. */
async function insertRanked(window: EventWindow): Promise<Array<Player>> {
    const players = await insertPlayers(120);
    const standings: Array<Score> = [
        ...Array.from({ length: 5 }, () => ({ points: 30, reachedAt: at(500) })),
        ...Array.from({ length: 70 }, () => ({ points: 20, reachedAt: at(100) })),
        ...Array.from({ length: 10 }, () => ({ points: 20, reachedAt: at(200) })),
        ...Array.from({ length: 35 }, () => ({ points: 20, reachedAt: null })),
    ];
    // In the opposite of id order between ties, so that only the query can sort them.
    for (const [index, player] of [...players.entries()].toReversed()) {
        await score(player, window, standings[index]);
    }

    return players;
}

describe("the leaderboard", () => {
    it("ranks by points, then the time they were reached, then the lower id", async () => {
        const server = startServer();
        const window = await insertWindow();
        const players = await insertPlayers(7);
        const standings: Array<Score> = [
            { points: 9, reachedAt: at(300) },
            { points: 5, reachedAt: at(100) },
            { points: 5, reachedAt: at(200) },
            { points: 5, reachedAt: at(200) },
            { points: 5, reachedAt: null },
            { points: 5, reachedAt: null },
            { points: 0 },
        ];
        for (const [index, player] of [...players.entries()].toReversed()) {
            await score(player, window, standings[index]);
        }

        for (const final of [false, true]) {
            now = at(final ? FROZEN_AT : 1800);
            if (final) {
                await server.freezer.freezeDue();
            }
            expect(await leaderboardOf(server, players[0], window)).toMatchObject({
                final,
                entries: players.slice(0, 6).map(({ id }, index) => ({
                    rank: index + 1,
                    id,
                    points: standings[index].points,
                })),
            });
        }
    });

    it("pages through ties, live and final, with the same entries in the same order", async () => {
        const window = await insertWindow();
        const players = await insertRanked(window);
        await score((await insertPlayers(1))[0], window, { points: 0 });
        const ranks = players.map(({ id }, index) => ({
            rank: index + 1,
            id,
            points: index < 5 ? 30 : 20,
        }));

        for (const final of [false, true]) {
            now = at(final ? FROZEN_AT : 1800);
            if (final) {
                await startServer().freezer.freezeDue();
            }
            const pages = await readPages(players[110], window);
            expect(pages.map((page) => page.entries.length)).toEqual([50, 50, 20]);
            expect(pages.flatMap((page) => page.entries)).toEqual(ranks);
            // The caller's own entry comes with every page, wherever it is.
            expect(pages.map((page) => page.me)).toEqual(Array(3).fill(ranks[110]));
            expect(pages.map((page) => page.final)).toEqual(Array(3).fill(final));
        }
    });

    it("neither skips nor repeats an entry that stays as it is while the ranking changes", async () => {
        const window = await insertWindow();
        const players = await insertRanked(window);
        const [last, middle] = [players[119], players[60]];
        const setPoints = ({ id }: Player, points: number) =>
            query(`
                update event_progress set points = ${points},
                    reached_at = '${at(1000).toISOString()}'
                where base_id = '${id}'
            `);
        now = at(1800);

        const pages = await readPages(last, window, async (page) => {
            if (page === 1) {
                // One from a later page overtakes everyone, and the last entry read falls back.
                await setPoints(middle, 99);
                await setPoints(players[49], 1);
            }
            if (page === 2) {
                // The ranking is frozen before the last page.
                now = at(FROZEN_AT);
                await startServer().freezer.freezeDue();
            }
        });

        expect(pages.map((page) => page.final)).toEqual([false, false, true]);
        const read = pages.flatMap((page) => page.entries.map((entry) => entry.id));
        const unchanged = players.filter((_, index) => index !== 60 && index !== 49);
        for (const { id } of unchanged) {
            expect(read.filter((entry) => entry === id)).toHaveLength(1);
        }
        expect(pages.at(-1)?.me).toEqual({ rank: 119, id: last.id, points: 20 });
    });

    it("shows the entry of the caller's base it names, in whichever world", async () => {
        const server = startServer();
        const window = await insertWindow();
        const [home, rival] = await insertPlayers(2);
        // The same account's base in another world.
        const away = { ...home, id: randomUUID(), homeWorldId: await insertWorld() };
        await database.insert(schema.bases).values({
            ...away,
            mapWorldId: away.homeWorldId,
            name: "away",
            resources: {},
            resourcesAt: start,
            buildings: {},
            x: 100,
            y: 100,
            version: 1,
        });
        await score(home, window, { points: 1, world: { id: home.homeWorldId, points: 1 } });
        await score(away, window, { points: 3, world: { id: away.homeWorldId, points: 4 } });
        await score(rival, window, { points: 2, world: { id: rival.homeWorldId, points: 2 } });
        const meOf = async (
            baseId: string | undefined,
            scope: EventScope = "personal",
            worldId = home.homeWorldId
        ) =>
            (await server.events.leaderboard(home.accountId, window.id, { scope, worldId, baseId }))
                .me;

        expect(await meOf(home.id)).toEqual({ rank: 2, id: home.id, points: 1 });
        expect(await meOf(away.id, "personal", away.homeWorldId)).toEqual({
            rank: 1,
            id: away.id,
            points: 3,
        });
        // Neither has a place among the bases of the other's world.
        expect(await meOf(away.id)).toBeNull();
        expect(await meOf(home.id, "personal", away.homeWorldId)).toBeNull();
        expect(await meOf(home.id, "world")).toEqual({ rank: 2, id: home.homeWorldId, points: 3 });
        expect(await meOf(away.id, "world")).toEqual({ rank: 1, id: away.homeWorldId, points: 4 });
        expect(await meOf(undefined)).toBeNull();
        await expect(meOf(rival.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("shows the caller's alliance and world, and nobody without points", async () => {
        const server = startServer();
        const window = await insertWindow();
        const [rival, newcomer] = await insertPlayers(2);
        const [player] = await insertPlayers(1, await insertWorld());
        const home = player.homeWorldId;
        const allianceId = await insertAlliance([player]);
        const rivalId = await insertAlliance([rival]);
        await score(player, window, {
            points: 1,
            alliance: { id: allianceId, points: 4 },
            world: { id: home, points: 2 },
        });
        await score(rival, window, {
            points: 2,
            alliance: { id: rivalId, points: 9 },
            // Saved by hand: a cursor's id may hold the separator.
            world: { id: "south/east", points: 5 },
        });

        const [noAccountBase] = [{ id: "", accountId: randomUUID(), homeWorldId: home }];
        for (const seconds of [60, 3600]) {
            now = at(seconds);
            expect(await leaderboardOf(server, player, window, "alliance")).toMatchObject({
                entries: [{ id: allianceId }],
                me: { rank: 1, id: allianceId, points: 4 },
            });
            expect(await leaderboardOf(server, player, window, "world")).toMatchObject({
                entries: [{ id: "south/east" }, { id: home }],
                me: { rank: 2, id: home, points: 2 },
            });
            for (const scope of ["personal", "alliance", "world"] as const) {
                expect(await leaderboardOf(server, newcomer, window, scope)).toMatchObject({
                    me: null,
                });
                expect(await leaderboardOf(server, noAccountBase, window, scope)).toMatchObject({
                    me: null,
                });
            }
        }
        const after = (cursor: string) =>
            getPage(player, window, { scope: "world", after: cursor });
        const time = at(60).toISOString();
        expect((await after(`5/${time}/south/east`)).page.entries).toMatchObject([{ id: home }]);
        expect((await after(`2/${time}/${home}`)).page).toMatchObject({
            entries: [],
            next: null,
        });
    });

    it.each([
        "",
        "5",
        "5/",
        "x//id",
        "5/yesterday/id",
        "5//",
        "-1//id",
        "5//a\0",
        `${"9".repeat(16)}//id`,
    ])("refuses the cursor %j", async (after) => {
        const [player] = await insertPlayers(1);
        const window = await insertWindow();

        expect((await getPage(player, window, { after })).status).toBe(400);
    });
});

/** Bases of two worlds, and an alliance in each, whose points the first world would sweep. */
async function twoWorlds(window: EventWindow) {
    const [first, second] = [await insertPlayers(4), await insertPlayers(2, await insertWorld())];
    const alliances: Array<string> = [];
    for (const [players, points] of [
        [first, 100],
        [second, 1],
    ] as const) {
        const allianceId = await insertAlliance([...players]);
        alliances.push(allianceId);
        for (const [index, player] of players.entries()) {
            await score(player, window, {
                points: points + 10 - index,
                alliance: { id: allianceId, points },
                world: { id: player.homeWorldId, points },
            });
        }
    }

    return { first, second, alliances };
}

describe("rankings per world", () => {
    it("has a first place and rewards of its own in each world, for bases and alliances", async () => {
        const server = startServer();
        const window = await insertWindow("gather-race");
        const { first, second, alliances } = await twoWorlds(window);
        const outsider = (await insertPlayers(1, await insertWorld()))[0];

        for (const final of [false, true]) {
            now = at(final ? 3 * DAY : 1800);
            if (final) {
                expect(await server.freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });
            }
            for (const [index, players] of [first, second].entries()) {
                const points = index === 0 ? 100 : 1;
                expect(await leaderboardOf(server, players[1], window)).toMatchObject({
                    final,
                    entries: players.map(({ id }, place) => ({
                        rank: place + 1,
                        id,
                        points: points + 10 - place,
                    })),
                    me: { rank: 2, id: players[1].id },
                });
                expect(await leaderboardOf(server, players[1], window, "alliance")).toMatchObject({
                    entries: [{ rank: 1, id: alliances[index], points: points * players.length }],
                    me: { rank: 1, id: alliances[index] },
                });
                expect(
                    (await leaderboardOf(server, players[1], window, "alliance")).entries
                ).toHaveLength(1);
                // Anyone reads any world, and has no place in another than its own.
                for (const scope of ["personal", "alliance"] as const) {
                    const home = players[0].homeWorldId;
                    const own = await leaderboardOf(server, players[0], window, scope);
                    for (const reader of [outsider, [first, second][1 - index][0]]) {
                        expect(await leaderboardOf(server, reader, window, scope, home)).toEqual({
                            ...own,
                            me: null,
                        });
                    }
                }
            }
            expect(await leaderboardOf(server, second[0], window, "world")).toMatchObject({
                entries: [
                    { rank: 1, id: first[0].homeWorldId, points: 400 },
                    { rank: 2, id: second[0].homeWorldId, points: 2 },
                ],
                me: { rank: 2 },
            });
            // A world nobody scored in has an empty list.
            expect(await leaderboardOf(server, outsider, window)).toMatchObject({
                final,
                entries: [],
                next: null,
                me: null,
            });
        }

        for (const [index, players] of [first, second].entries()) {
            const [winner, runnerUp] = players;
            expect(await prizesOf(winner)).toMatchObject([
                {
                    details: { rank: 1, allianceId: alliances[index], allianceRank: 1 },
                    reward: { resources: { alpha: 100 }, items: { "crate-alpha": 1 } },
                },
            ]);
            expect(await prizesOf(runnerUp)).toMatchObject([
                {
                    details: { rank: 2, allianceRank: 1 },
                    reward: { items: { "speedup-1m": 1, "crate-alpha": 1 } },
                },
            ]);
        }
        expect(await prizesOf(outsider)).toEqual([]);
    });

    it("needs a world for bases and alliances, and refuses one that doesn't exist", async () => {
        const window = await insertWindow();
        const [player] = await insertPlayers(1);
        await score(player, window, { points: 3 });

        for (const scope of ["personal", "alliance"]) {
            const missing = await getPage(player, window, { scope, worldId: undefined });
            expect(missing).toMatchObject({ status: 400, page: { error: "BAD_REQUEST" } });
            expect(missing.page.message).toContain("worldId");
            expect((await getPage(player, window, { scope, worldId: "one" })).status).toBe(400);
            expect(await getPage(player, window, { scope, worldId: randomUUID() })).toMatchObject({
                status: 404,
                page: { error: "UNKNOWN_WORLD" },
            });
        }
        expect(await getPage(player, window, { worldId: undefined })).toMatchObject({
            status: 400,
        });
        expect(await getPage(player, window, { scope: "world", worldId: undefined })).toMatchObject(
            { status: 200 }
        );

        // An id in capitals is the same world, live and frozen.
        for (const seconds of [1800, FROZEN_AT]) {
            now = at(seconds);
            await startServer().freezer.freezeDue();
            const worldId = player.homeWorldId.toUpperCase();
            expect(await getPage(player, window, { worldId })).toMatchObject({
                page: {
                    final: seconds === FROZEN_AT,
                    entries: [{ id: player.id }],
                    me: { rank: 1, id: player.id },
                },
            });
        }
    });

    it("freezes every world once, with two servers at it at once, behind a refund", async () => {
        const [one, other] = [startServer(), startServer()];
        const window = await insertWindow("gather-race");
        const { first, second } = await twoWorlds(window);
        await insertWorld();
        now = at(3 * DAY);

        // A refund of points in the window holds its lock; both freezes wait for it.
        const refund = await holdLock(windowLock(window));
        const passes = [one.freezer.freezeDue(), other.freezer.freezeDue()];
        await expectSessions(database, "wait_event_type = 'Lock'", 2);
        await query(`update event_progress set points = 0 where base_id = '${second[0].id}'`);
        await refund.release();

        const frozen = (await Promise.all(passes)).map((pass) => pass.frozenWindows);
        expect(frozen.toSorted((left, right) => left - right)).toEqual([0, 1]);
        expect(await savedRanks(window.id)).toEqual({ personal: 5, alliance: 2, world: 2 });
        // The second world's runner-up moved up in it, and the first world is as it was.
        for (const [player, rank] of [
            [first[0], 1],
            [first[1], 2],
            [second[1], 1],
        ] as const) {
            expect(await prizesOf(player)).toMatchObject([{ details: { rank } }]);
        }
        expect(await prizesOf(second[0])).toMatchObject([{ details: { rank: null } }]);
        await one.freezer.freezeDue({ sweep: true });
        expect(await query("select base_id from prizes")).toHaveLength(6);
    });

    it("saves nothing of a freeze that fails in the middle, and all of it the next time", async () => {
        const server = startServer();
        const window = await insertWindow("gather-race");
        const { second } = await twoWorlds(window);
        now = at(3 * DAY);
        await query(`
            create function refuse() returns trigger language plpgsql as
                $$ begin raise exception 'told to fail'; end $$;
            create trigger refuse_prize before insert on prizes for each row
                when (new.base_id = '${second[0].id}') execute function refuse();
        `);

        expect((await server.freezer.freezeDue()).failedWindows).toHaveLength(1);
        expect(await resultsOf(window.id)).toEqual([]);
        expect(await savedRanks(window.id)).toEqual({});
        expect(await query("select 1 from prizes")).toEqual([]);

        await query("drop trigger refuse_prize on prizes");
        expect(await server.freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });
        expect(await query("select 1 from prizes")).toHaveLength(6);
    });

    it("freezes a window that nobody scored in, and cleans every world's ranks up", async () => {
        const server = startServer();
        const [empty, scored] = [await insertWindow("gather-race"), await insertWindow()];
        const { first, second } = await twoWorlds(scored);
        now = at(3 * DAY);
        expect(await server.freezer.freezeDue()).toMatchObject({ frozenWindows: 2 });
        for (const player of [first[0], second[0]]) {
            expect(await leaderboardOf(server, player, empty)).toMatchObject({
                final: true,
                entries: [],
                me: null,
            });
        }
        expect(await savedRanks(empty.id)).toEqual({});

        now = addMilliseconds(at(3600), HISTORY_MS);
        expect(await server.maintenance.run(0)).toMatchObject({ eventRankings: 8 });
        // The alliances' totals of both worlds stay: they pay members who return.
        expect(await savedRanks(scored.id)).toEqual({ alliance: 2 });
    });

    it("reads only the points of the world it ranks", async () => {
        const window = await insertWindow();
        const { rows } = await database.execute<{ id: string }>(FIRST_WORLD);
        const worlds = [rows[0].id];
        for (let index = 0; index < 4; index++) {
            worlds.push(await insertWorld());
        }
        const [reader] = await insertPlayers(1);
        await query(`
            create table fillers as select gen_random_uuid() as id, world.id as world_id, i,
                    md5(world.id::text || i % 50)::uuid as alliance_id
                from worlds world, generate_series(1, 2000) i order by random();
            insert into accounts (id, created_at) select id, now() from fillers;
            insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
                    resources_at, buildings, x, y, version)
                select id, id, world_id, world_id, 'filler ' || i, '{}', '${start.toISOString()}',
                    '{}', i, 1, 1 from fillers;
            insert into event_progress (base_id, window_id, world_id, points, delivered)
                select id, '${window.id}', world_id, i, false from fillers;
            insert into event_alliance_points
                    (base_id, window_id, world_id, alliance_id, window_ends_at, points)
                select id, '${window.id}', world_id, alliance_id,
                    '${window.endsAt.toISOString()}', i from fillers;
            analyze;
        `);
        const counting = new CountingUnitOfWork(connectForTest(databaseUrl, { poolSize: 1 }));
        const server = startServer({ unitOfWork: counting });

        for (const worldId of [worlds[0], worlds[3]]) {
            expect(
                (await leaderboardOf(server, reader, window, "personal", worldId)).entries[0].points
            ).toBe(2000);
            expect(counting.rowsRead.event_progress).toBe(2000);
            await leaderboardOf(server, reader, window, "alliance", worldId);
            expect(counting.rowsRead.event_alliance_points).toBe(2000);
        }
    });

    it("shows what a simple model ranks, on every page of every world, live and frozen", async () => {
        const window = await insertWindow("gather-race");
        const seed = Math.floor(Math.random() * 2 ** 31);
        const random = seeded(seed);
        const pick = <T>(values: ReadonlyArray<T>) => values[Math.floor(random() * values.length)];

        type Entry = { id: string; world: string; points: number; reachedAt: Date | null };
        const scored: Record<EventScope, Map<string, Entry>> = {
            personal: new Map(),
            alliance: new Map(),
            world: new Map(),
        };
        const add = (scope: EventScope, id: string, world: string, points: number, time: Date) => {
            const { points: before, reachedAt } = scored[scope].get(id) ?? {
                points: 0,
                reachedAt: null,
            };
            scored[scope].set(id, {
                id,
                world,
                points: before + points,
                reachedAt: reachedAt && reachedAt > time ? reachedAt : time,
            });
        };
        const worlds: Array<{ id: string; players: Array<Player> }> = [];
        for (const size of [130, 61, 50, 1, 0]) {
            const id =
                worlds.length === 0
                    ? (await query<{ id: string }>(FIRST_WORLD))[0].id
                    : await insertWorld();
            const players = size === 0 ? [] : await insertPlayers(size, id);
            const alliances: Array<string> = [];
            // Alliances of one base in the first world, so theirs has pages too.
            for (const player of players.slice(0, 70)) {
                alliances.push(await insertAlliance([player]));
            }
            for (const player of players) {
                // Few different points and times, so that many tie.
                const [points, given, toWorld] = [
                    pick([0, 1, 2, 3]),
                    pick([0, 1, 2]),
                    pick([1, 5]),
                ];
                const reachedAt = at(pick([60, 120, 180]));
                const allianceId = pick(alliances);
                await score(player, window, {
                    points,
                    reachedAt,
                    alliance: { id: allianceId, points: given },
                    world: { id, points: toWorld },
                });
                add("personal", player.id, id, points, reachedAt);
                if (given > 0) {
                    add("alliance", allianceId, id, given, reachedAt);
                }
                add("world", id, id, toWorld, reachedAt);
            }
            worlds.push({ id, players });
        }
        /** The board as the docs describe it, worked out from every entry. */
        const boardOf = (scope: EventScope, worldId: string) =>
            [...scored[scope].values()]
                .filter(
                    ({ points, world }) => points > 0 && (scope === "world" || world === worldId)
                )
                .toSorted(
                    (left, right) =>
                        right.points - left.points ||
                        left.reachedAt!.getTime() - right.reachedAt!.getTime() ||
                        (left.id < right.id ? -1 : 1)
                )
                .map(({ id, points }, index) => ({ rank: index + 1, id, points }));

        const membersOf = new Map(
            (
                await query<{ baseId: string; allianceId: string }>(
                    `select base_id as "baseId", alliance_id as "allianceId" from alliance_memberships`
                )
            ).map(({ baseId, allianceId }) => [baseId, allianceId])
        );
        for (const final of [false, true]) {
            now = at(final ? 3 * DAY : 1800);
            if (final) {
                await startServer().freezer.freezeDue();
            }
            for (const { id: worldId } of worlds) {
                for (const scope of ["personal", "alliance", "world"] as const) {
                    const board = boardOf(scope, worldId);
                    const { players } = pick(worlds.filter((world) => world.players.length > 0));
                    const reader = pick(players);
                    const ownId = {
                        personal: reader.id,
                        alliance: membersOf.get(reader.id),
                        world: reader.homeWorldId,
                    }[scope];
                    const pages = await readPages(reader, window, undefined, { scope, worldId });
                    const about = `seed ${seed}, ${scope} of ${worldId}, final ${final}`;

                    expect(
                        pages.flatMap((page) => page.entries),
                        about
                    ).toEqual(board);
                    expect(pages, about).toHaveLength(Math.max(1, Math.ceil(board.length / 50)));
                    for (const page of pages) {
                        expect(page.final, about).toBe(final);
                        expect(page.me, about).toEqual(
                            board.find(({ id }) => id === ownId) ?? null
                        );
                    }
                }
            }
        }

        // gather-race pays the first three bases, and the members of the first alliance.
        const winners = new Set<string>();
        for (const { id } of worlds) {
            const best = boardOf("alliance", id)[0]?.id;
            for (const entry of boardOf("personal", id).slice(0, 3)) {
                winners.add(entry.id);
            }
            for (const [baseId, allianceId] of membersOf) {
                if (allianceId === best) {
                    winners.add(baseId);
                }
            }
        }
        const paid = (await query<{ id: string }>(`select base_id as "id" from prizes`)).map(
            ({ id }) => id
        );
        expect(paid.toSorted(), `seed ${seed}`).toEqual([...winners].toSorted());
    });
});

/** Random numbers from 0 to 1 that a seed gives again. */
function seeded(seed: number): () => number {
    let state = seed;

    return () => {
        state = (Math.imul(state, 48_271) >>> 0) % 2_147_483_647 || 1;
        return state / 2_147_483_647;
    };
}

describe("a leaderboard past the event history", () => {
    const historyEnd = addMilliseconds(at(3600), HISTORY_MS);

    it("is gone, and reading it never freezes the window", async () => {
        const server = startServer();
        const [player] = await insertPlayers(1);
        const window = await insertWindow();
        await score(player, window, { points: 30, world: { id: player.homeWorldId, points: 3 } });

        now = historyEnd;
        for (const scope of ["personal", "alliance", "world"] as const) {
            await expect(leaderboardOf(server, player, window, scope)).rejects.toThrow(
                "UNKNOWN_EVENT"
            );
        }
        expect(await resultsOf(window.id)).toEqual([]);
        expect(await savedRanks(window.id)).toEqual({});

        // Nothing was lost: with a longer history, the freeze has all of it.
        const longer = startServer({ eventHistoryMs: 2 * HISTORY_MS });
        expect(await leaderboardOf(longer, player, window)).toMatchObject({ final: false });
        expect(await longer.freezer.freezeDue()).toMatchObject({ frozenWindows: 1 });
        expect(await leaderboardOf(longer, player, window)).toMatchObject({
            final: true,
            entries: [{ rank: 1, id: player.id, points: 30 }],
        });
    });

    it("stays gone with a longer history, and is never ranked again from what is left", async () => {
        const server = startServer();
        const [player, away] = await insertPlayers(2);
        const allianceId = await insertAlliance([player, away]);
        const window = await insertWindow();
        await score(player, window, { points: 30, alliance: { id: allianceId, points: 9 } });
        await score(away, window, { points: 10, alliance: { id: allianceId, points: 9 } });
        now = at(2 * DAY);
        await visit(server, player);
        await server.maintenance.run(0);
        now = addMilliseconds(historyEnd, -1);
        expect(await leaderboardOf(server, player, window)).toMatchObject({
            final: true,
            entries: [{ points: 30 }, { points: 10 }],
        });

        now = historyEnd;
        await expect(leaderboardOf(server, player, window)).rejects.toThrow("UNKNOWN_EVENT");
        expect(await server.maintenance.run(0)).toMatchObject({ eventRankings: 2 });
        // The away player's own row is still there, and would make a ranking of one.
        expect(await progressRows(window.id)).toMatchObject({ progress: 1 });
        const longer = startServer({ eventHistoryMs: 2 * HISTORY_MS });
        for (const scope of ["personal", "alliance", "world"] as const) {
            await expect(leaderboardOf(longer, player, window, scope)).rejects.toThrow(
                "UNKNOWN_EVENT"
            );
        }
        expect(await longer.maintenance.run(0)).toMatchObject({ frozenWindows: 0 });
    });

    it("leaves a match its worlds' points, and no new match can count the window", async () => {
        const server = startServer();
        const [red] = await insertPlayers(1);
        const [blue] = await insertPlayers(1, await insertWorld());
        const windows = [await insertWindow(), await insertWindow(), await insertWindow()];
        const other = await insertWindow();
        for (const window of [...windows, other]) {
            await score(red, window, { points: 1, world: { id: red.homeWorldId, points: 8 } });
            await score(blue, window, { points: 1, world: { id: blue.homeWorldId, points: 5 } });
        }
        const request = {
            formatId: "weekly",
            worldIds: [red.homeWorldId, blue.homeWorldId],
            windowIds: windows.map(({ id }) => id),
        };
        const { id: matchId } = await server.worlds.createMatch("operator", request);
        const standings = async () => {
            const { windows: played, worlds } = await server.worlds.matchStandings(matchId);
            return { played, worlds };
        };
        now = at(2 * DAY);
        // A read freezes nothing: the match is undecided until the freeze.
        expect((await standings()).worlds[0]).toMatchObject({ victoryPoints: 0 });
        await server.freezer.freezeDue();
        const before = await standings();
        expect(before.worlds[0]).toEqual({ worldId: red.homeWorldId, victoryPoints: 5 });

        now = historyEnd;
        await visit(server, red);
        await visit(server, blue);
        expect(await server.maintenance.run(0)).toMatchObject({ eventProgress: 8 });

        expect(await savedRanks(windows[0].id)).toEqual({ world: 2 });
        expect(await savedRanks(other.id)).toEqual({});
        expect(await standings()).toEqual(before);
        await expect(
            server.worlds.createMatch("operator", {
                ...request,
                windowIds: [other.id, ...request.windowIds.slice(1)],
            })
        ).rejects.toThrow("UNKNOWN_EVENT");
    });
});
