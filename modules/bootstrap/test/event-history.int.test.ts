import { randomUUID } from "node:crypto";

import { buildApi, DevAuthenticator } from "@4x-engine/api";
import {
    createServices,
    type LeaderboardView,
    type ServiceDependencies,
} from "@4x-engine/application";
import {
    addSeconds,
    MS_PER_HOUR,
    scheduleIdOf,
    type ContentPack,
    type EventTemplate,
    type EventWindow,
    type Work,
} from "@4x-engine/core";
import { PgUnitOfWork, runMigrations, schema, type Connection } from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { fixturePack, unbootedPack } from "./content-packs.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pack = loadContentPack(fixturePack);

const start = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => addSeconds(start, seconds);
const DAY = 86_400;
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
    now = start;
});

/** A server of its own: the services over another connection pool, on the shared clock. */
function startServer(changes: Partial<ServiceDependencies> = {}) {
    return createServices({
        pack,
        packIdentity: unbootedPack,
        clock: { now: () => now },
        unitOfWork: new PgUnitOfWork(connectForTest(databaseUrl)),
        authenticator: new DevAuthenticator("test"),
        ...changes,
    });
}

type Server = ReturnType<typeof startServer>;

const withEvents = (change: Partial<EventTemplate>): ContentPack => ({
    ...pack,
    events: pack.events.map((template) => ({ ...template, ...change })),
});

type Player = { id: string; accountId: string };

/** Bases founded at `start`, in id order. */
async function insertPlayers(count: number): Promise<Array<Player>> {
    const players = Array.from({ length: count }, () => ({
        id: randomUUID(),
        accountId: randomUUID(),
    })).toSorted((left, right) => (left.id < right.id ? -1 : 1));
    const placed = await database.$count(schema.bases);
    await database
        .insert(schema.accounts)
        .values(players.map(({ accountId }) => ({ id: accountId, name: "p", createdAt: start })));
    await database.insert(schema.bases).values(
        players.map((player, index) => ({
            ...player,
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
    await database
        .insert(schema.alliances)
        .values({ id, name: id, leaderBaseId: members[0].id, createdAt: start });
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
    group?: { id: string; points: number };
    delivered?: boolean;
};

/** What a save leaves of a base's points in a window. */
async function score(
    player: Player,
    window: EventWindow,
    { points = 0, reachedAt = at(60), alliance, group, delivered = false }: Score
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
    if (group) {
        await database
            .insert(schema.eventGroupPoints)
            .values({ ...key, groupId: group.id, points: group.points, reachedAt });
    }
}

const query = async <Row extends Record<string, unknown>>(text: string) =>
    (await database.execute<Row>(text)).rows;

/** The event rewards in the base's inbox, oldest first. */
const rewardsOf = ({ id }: Player) =>
    query<{ id: string; payload: object }>(`
        select id, payload from reports where base_id = '${id}' and id like 'event%'
        order by sequence
    `);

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
    scope: "personal" | "alliance" | "group" = "personal"
) => server.events.leaderboard(player.accountId, window.id, { scope });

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
});

type Page = LeaderboardView & { error?: string };

/** A page of the leaderboard as the player's client asks for it. */
async function getPage(player: Player, window: EventWindow, request: Record<string, string>) {
    const api = buildApi(startServer());
    const token = await new DevAuthenticator("test").issueToken(player.accountId);
    const answer = await api.inject({
        method: "GET",
        url: `/events/${window.id}/leaderboard`,
        query: request,
        headers: { authorization: `Bearer ${token}` },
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

    it("shows the caller's alliance and group, and nobody without points", async () => {
        const server = startServer();
        const window = await insertWindow();
        const [player, rival, newcomer] = await insertPlayers(3);
        const groups = { [player.id]: "north/east", [rival.id]: "south" };
        for (const [baseId, groupId] of Object.entries(groups)) {
            await server.groups.assignGroup(baseId, groupId);
        }
        const allianceId = await insertAlliance([player]);
        const rivalId = await insertAlliance([rival]);
        await score(player, window, {
            points: 1,
            alliance: { id: allianceId, points: 4 },
            group: { id: "north/east", points: 2 },
        });
        await score(rival, window, {
            points: 2,
            alliance: { id: rivalId, points: 9 },
            group: { id: "south", points: 5 },
        });

        const [noAccountBase] = [{ id: "", accountId: randomUUID() }];
        for (const seconds of [60, 3600]) {
            now = at(seconds);
            expect(await leaderboardOf(server, player, window, "alliance")).toMatchObject({
                me: { rank: 2, id: allianceId, points: 4 },
            });
            expect(await leaderboardOf(server, player, window, "group")).toMatchObject({
                entries: [{ id: "south" }, { id: "north/east" }],
                me: { rank: 2, id: "north/east", points: 2 },
            });
            for (const scope of ["personal", "alliance", "group"] as const) {
                expect(await leaderboardOf(server, newcomer, window, scope)).toMatchObject({
                    me: null,
                });
                expect(await leaderboardOf(server, noAccountBase, window, scope)).toMatchObject({
                    me: null,
                });
            }
        }
        // A cursor's id may hold the separator.
        const after = (cursor: string) =>
            getPage(player, window, { scope: "group", after: cursor });
        const time = at(60).toISOString();
        expect((await after(`5/${time}/south`)).page.entries).toMatchObject([{ id: "north/east" }]);
        expect((await after(`2/${time}/north/east`)).page).toMatchObject({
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
