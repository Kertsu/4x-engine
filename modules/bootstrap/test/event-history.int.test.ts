import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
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
import { TEST_AUTH } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pack = loadContentPack(fixturePack);

const start = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => addSeconds(start, seconds);
const DAY = 86_400;
const HISTORY_MS = 30 * MS_PER_DAY;
const MARGIN_MS = 24 * MS_PER_HOUR;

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

/** What a save leaves of a base's points in a window. */
async function score(
    player: Player,
    window: EventWindow,
    { points = 0, reachedAt = at(60), alliance, world, delivered = false }: Score
) {
    const key = { baseId: player.id, windowId: window.id };
    const scheduled = scheduleIdOf(window.id) !== null;
    await database.insert(schema.eventProgress).values({
        ...key,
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

const leaderboardOf = (
    server: Server,
    player: Player,
    window: EventWindow,
    scope: "personal" | "alliance" | "world" = "personal"
) => server.events.leaderboard(player.accountId, window.id, { scope, baseId: player.id });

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
                insert into event_rankings (window_id, scope, rank, id, points, claim_ends_at)
                    select id, 'alliance', 1, '${allianceId}', 3,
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
            finalizedWindows: 1,
            eventProgress: 1,
        });
        now = at(200 * DAY);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
            finalizedWindows: 0,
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

    it("has its rank rewards, also when no pass ran for longer than the history", async () => {
        const server = startServer();
        const [first, second] = await insertPlayers(2);
        const window = await insertWindow("gather-race");
        await score(first, window, { points: 20 });
        await score(second, window, { points: 10 });

        now = at(100 * DAY);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ finalizedWindows: 1 });

        expect(await rewardsOf(first)).toMatchObject([
            { id: `event-rank:${window.id}`, payload: { rank: 1 } },
        ]);
        expect(await rewardsOf(second)).toMatchObject([{ payload: { rank: 2 } }]);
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
            finalizedWindows: 1,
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
        now = at(3600);
        await leaderboardOf(server, player, window);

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
            finalizedWindows: 0,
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
            finalizedWindows: 1,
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
            players.map(({ id }) => ({
                baseId: id,
                windowId: window.id,
                points: 1,
                reachedAt: at(60),
                delivered: true,
            }))
        );
        await database.execute("update bases set resources_at = resources_at + interval '1 day'");
        now = at(3600);
        await leaderboardOf(one, players[0], window);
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

describe("finalising", () => {
    it("freezes a window and pays its ranks once, with two servers at it at once", async () => {
        const [one, other] = [startServer(), startServer()];
        const [first, second] = await insertPlayers(2);
        const window = await insertWindow("gather-race");
        await score(first, window, { points: 20 });
        await score(second, window, { points: 10 });
        now = at(3 * DAY);

        // The first server has saved the result and waits to pay; the second waits for its result.
        const payment = await holdLock(`select * from bases where id = '${first.id}' for update`);
        const passes = [one.maintenance.run(MARGIN_MS)];
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        passes.push(other.maintenance.run(MARGIN_MS));
        await expectSessions(database, "wait_event_type = 'Lock'", 2);
        expect(await resultsOf(window.id)).toEqual([]);
        await payment.release();

        const finalized = (await Promise.all(passes)).map((counts) => counts.finalizedWindows);
        expect(finalized).toEqual([1, 0]);
        expect(await savedRanks(window.id)).toEqual({ personal: 2 });
        expect(await rewardsOf(first)).toHaveLength(1);
        expect(await rewardsOf(second)).toHaveLength(1);
    });

    it("keeps a scheduled window's end for every base when a new pack makes it longer", async () => {
        const server = startServer();
        const [scorer, other] = await insertPlayers(2);
        const schedule = await server.events.createSchedule({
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

        now = at(3601);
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
    it("takes points and tiers back until the window is finalised, then cleanup takes the rest", async () => {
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
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ finalizedWindows: 0 });
        expect(await beta()).toBe(7);
        receipts.void("order", now);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ refundedReceipts: 1 });
        expect(await beta()).toBe(0);

        now = at(2 * DAY);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
            finalizedWindows: 1,
            eventProgress: 2,
        });
        const board = await leaderboardOf(server, player, window);
        expect(board).toMatchObject({ entries: [{ id: rival.id, points: 10 }], me: null });
    });
});

type Page = LeaderboardView & { error?: string };

/** A page of the leaderboard as the player's client asks for it. */
async function getPage(player: Player, window: EventWindow, request: Record<string, string>) {
    const server = startServer();
    const api = buildApi(server);
    const { accessToken } = await server.sessions.start(player.accountId);
    const answer = await api.inject({
        method: "GET",
        url: `/events/${window.id}/leaderboard`,
        query: { baseId: player.id, ...request },
        headers: { authorization: `Bearer ${accessToken}` },
    });
    await api.close();

    return { status: answer.statusCode, page: answer.json<Page>() };
}

/** Follows `next` from the first page. `between` runs after each page, with its number. */
async function readPages(
    player: Player,
    window: EventWindow,
    between: (page: number) => Promise<unknown> = async () => {}
): Promise<Array<Page>> {
    const pages: Array<Page> = [];
    let after: Record<string, string> = {};
    while (true) {
        const { status, page } = await getPage(player, window, after);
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
            now = at(final ? 3600 : 1800);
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
            now = at(final ? 3600 : 1800);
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
                now = at(3600);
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
        const meOf = async (baseId: string | undefined, scope: EventScope = "personal") =>
            (await server.events.leaderboard(home.accountId, window.id, { scope, baseId })).me;

        expect(await meOf(home.id)).toEqual({ rank: 3, id: home.id, points: 1 });
        expect(await meOf(away.id)).toEqual({ rank: 1, id: away.id, points: 3 });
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
                me: { rank: 2, id: allianceId, points: 4 },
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

describe("a leaderboard past the event history", () => {
    const historyEnd = addMilliseconds(at(3600), HISTORY_MS);

    it("is gone, and reading it never finalises the window", async () => {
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

        // Nothing was lost: with a longer history, all of it is finalised.
        const longer = startServer({ eventHistoryMs: 2 * HISTORY_MS });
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
        expect(await longer.maintenance.run(0)).toMatchObject({ finalizedWindows: 0 });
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
        const { id: matchId } = await server.worlds.createMatch(request);
        const standings = async () => {
            const { windows: played, worlds } = await server.worlds.matchStandings(matchId);
            return { played, worlds };
        };
        now = at(2 * DAY);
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
            server.worlds.createMatch({
                ...request,
                windowIds: [other.id, ...request.windowIds.slice(1)],
            })
        ).rejects.toThrow("UNKNOWN_EVENT");
    });
});
