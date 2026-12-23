import { rm } from "node:fs/promises";

import type { AllianceView, JoinRequestView } from "@4x-engine/application";
import {
    addSeconds,
    KEPT_REPEATED_REPORTS,
    KEPT_REPORTS,
    memberJoinedReport,
    type JoinPolicy,
} from "@4x-engine/core";
import { PgUnitOfWork, runMigrations, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { allianceOf, foundPlayer, memberIds, type Player } from "./alliance-players.js";
import { createPack } from "./content-packs.js";
import { behindBaseLock, inAllianceLockOrder } from "./postgres-locks.js";
import { pruneHiddenReports } from "./report-pruning.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SIZE = 3;

let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>>;
/** Where `app` runs. */
let appUrl: string;
let database: Connection["db"];
/** Alliances of up to SIZE, with a rank that may change who joins. */
let app: FastifyInstance;

/** A server for a pack with these settings in base.json. */
async function startApp(databaseUrl: string, base: object): Promise<FastifyInstance> {
    const directory = await createPack({
        resources: [{ id: "supply", starting: 20, defaultStorage: 100 }],
        buildings: [],
        base,
    });
    try {
        return await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            clock: { now: () => now },
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

beforeAll(async () => {
    postgres = await startPostgres();
    appUrl = await postgres.createDatabase();
    app = await startApp(appUrl, {
        allianceSize: SIZE,
        allianceRanks: [
            { id: "member" },
            { id: "gatekeeper", permissions: ["editJoinSettings", "approveRequests"] },
        ],
    });
}, 120_000);

afterAll(async () => {
    await app?.close();
    await postgres?.stop();
});

beforeEach(() => {
    database = connectForTest(appUrl);
});

const players = (count: number, on = app) =>
    Promise.all(Array.from({ length: count }, () => foundPlayer(on)));

const setPolicy = (player: Player, joinPolicy: JoinPolicy) =>
    player.send("PATCH", "/join-settings", { joinPolicy });

/** An alliance with `policy`, led by `leader`, with the `others` in it. */
async function allianceWith(
    policy: JoinPolicy,
    leader: Player,
    ...others: Array<Player>
): Promise<string> {
    const allianceId = await allianceOf(leader, ...others);
    expect((await setPolicy(leader, policy)).statusCode).toBe(200);

    return allianceId;
}

const requesterIds = async (member: Player) =>
    (await member.get("/requests"))
        .json<{ requests: Array<JoinRequestView> }>()
        .requests.map(({ baseId }) => baseId);

/** What a player's own alliance route shows: its alliance's id, and the one it asked to join. */
async function standing(player: Player) {
    const { alliance, request } = (await player.get()).json<{
        alliance: AllianceView | null;
        request: JoinRequestView | null;
    }>();
    return { allianceId: alliance?.id ?? null, askedId: request?.allianceId ?? null };
}

const joinReport = (allianceId: string, baseId: string, joinedBy: string) => ({
    id: expect.any(String),
    type: "alliance.memberJoined",
    at: now.toISOString(),
    payload: { allianceId, baseId, joinedBy },
    read: false,
});

describe("an approval", () => {
    it("tells every member, the new one included, and drops the request", async () => {
        const [leader, member, joining, outsider] = await players(4);
        const allianceId = await allianceOf(leader, member);
        await joining.post("/request", { allianceId });

        const approved = await leader.post("/approve", { baseId: joining.id });

        expect(approved.statusCode).toBe(200);
        for (const told of [leader, member, joining]) {
            expect(await told.reports("alliance.memberJoined")).toContainEqual(
                joinReport(allianceId, joining.id, "request")
            );
        }
        // The first to join was told of both joins; the one who came last only of its own.
        expect(await member.reports("alliance.memberJoined")).toHaveLength(2);
        expect(await joining.reports("alliance.memberJoined")).toHaveLength(1);
        expect(await outsider.reports("alliance.memberJoined")).toEqual([]);
        expect(await standing(joining)).toEqual({ allianceId, askedId: null });
    });

    it("into a full alliance tells nobody, and keeps the request", async () => {
        const [leader, second, third, late] = await players(4);
        const allianceId = await allianceOf(leader, second, third);
        await late.post("/request", { allianceId });

        const refused = await leader.post("/approve", { baseId: late.id });

        expect(refused.json().error).toBe("ALLIANCE_FULL");
        expect(await leader.reports("alliance.memberJoined")).toHaveLength(2);
        expect(await memberIds(app, allianceId, leader)).toEqual(
            [leader.id, second.id, third.id].toSorted()
        );
        expect(await standing(late)).toEqual({ allianceId: null, askedId: allianceId });
    });
});

describe("the join policy", () => {
    it("is request at first, and the leader or an editJoinSettings rank changes it", async () => {
        const [leader, gatekeeper, member] = await players(3);
        const allianceId = await allianceOf(leader, gatekeeper, member);
        await leader.post("/rank", { baseId: gatekeeper.id, rankId: "gatekeeper" });
        const shown = async () =>
            (await app.inject({ url: `/alliances/${allianceId}`, headers: member.headers })).json()
                .joinPolicy;
        expect(await shown()).toBe("request");

        expect((await setPolicy(member, "open")).json().error).toBe("NOT_PERMITTED");
        expect((await setPolicy(gatekeeper, "open")).json()).toMatchObject({
            id: allianceId,
            joinPolicy: "open",
        });
        expect(await shown()).toBe("open");
        expect((await setPolicy(leader, "closed")).json().joinPolicy).toBe("closed");

        const [outsider] = await players(1);
        expect((await setPolicy(outsider, "open")).json().error).toBe("NOT_IN_ALLIANCE");
        const unknown = await leader.send("PATCH", "/join-settings", { joinPolicy: "secret" });
        expect(unknown.statusCode).toBe(400);
        // Nothing asked for, nothing changed.
        expect((await leader.send("PATCH", "/join-settings", {})).json().joinPolicy).toBe("closed");
    });

    it("open lets a base in at once, also one that had asked, and tells every member", async () => {
        const [leader, joining] = await players(2);
        const allianceId = await allianceOf(leader);
        await joining.post("/request", { allianceId });
        await setPolicy(leader, "open");
        // Opening the alliance let nobody in by itself.
        expect(await requesterIds(leader)).toEqual([joining.id]);
        expect(await memberIds(app, allianceId, leader)).toEqual([leader.id]);

        const joined = await joining.post("/join", { allianceId });

        expect(joined.statusCode, joined.body).toBe(200);
        expect(joined.json<AllianceView>().members).toContainEqual(
            expect.objectContaining({ baseId: joining.id, rankId: "member", titleId: null })
        );
        expect(await requesterIds(leader)).toEqual([]);
        for (const told of [leader, joining]) {
            expect(await told.reports("alliance.memberJoined")).toEqual([
                joinReport(allianceId, joining.id, "open"),
            ]);
        }
    });

    it("open still takes requests, and approves them as before", async () => {
        const [leader, asking] = await players(2);
        const allianceId = await allianceWith("open", leader);

        expect((await asking.post("/request", { allianceId })).statusCode).toBe(200);
        expect((await leader.post("/approve", { baseId: asking.id })).statusCode).toBe(200);

        expect(await standing(asking)).toEqual({ allianceId, askedId: null });
    });

    it("request refuses a join without an approval", async () => {
        const [leader, joining] = await players(2);
        const allianceId = await allianceOf(leader);

        const refused = await joining.post("/join", { allianceId });

        expect(refused.statusCode).toBe(409);
        expect(refused.json().error).toBe("ALLIANCE_NOT_OPEN");
        expect(await standing(joining)).toEqual({ allianceId: null, askedId: null });
    });

    it("closed refuses joins and requests, and drops the requests there are", async () => {
        const [leader, first, second, elsewhere, other] = await players(5);
        const allianceId = await allianceOf(leader);
        const otherAlliance = await allianceOf(other);
        for (const asking of [first, second]) {
            await asking.post("/request", { allianceId });
        }
        await elsewhere.post("/request", { allianceId: otherAlliance });

        expect((await setPolicy(leader, "closed")).statusCode).toBe(200);

        for (const dropped of [first, second]) {
            expect(await standing(dropped)).toEqual({ allianceId: null, askedId: null });
            expect(await dropped.reports("alliance.requestDropped")).toEqual([
                {
                    id: expect.any(String),
                    type: "alliance.requestDropped",
                    at: now.toISOString(),
                    payload: { allianceId },
                    read: false,
                },
            ]);
        }
        expect(await standing(elsewhere)).toEqual({ allianceId: null, askedId: otherAlliance });
        expect(await elsewhere.reports("alliance.requestDropped")).toEqual([]);
        for (const path of ["/join", "/request"]) {
            const refused = await first.post(path, { allianceId });
            expect(refused.statusCode).toBe(409);
            expect(refused.json().error).toBe("ALLIANCE_CLOSED");
        }
        // Closed again: there is nothing to drop, so nobody hears of it twice.
        expect((await setPolicy(leader, "closed")).statusCode).toBe(200);
        expect(await first.reports("alliance.requestDropped")).toHaveLength(1);
    });

    it("tells more bases than one statement takes that their requests are gone", async () => {
        const report = { id: "many", type: "alliance.requestDropped", at: now, payload: {} };
        const baseIds = Array.from({ length: 11_000 }, () => crypto.randomUUID());

        await new PgUnitOfWork(database).run(({ reports }) =>
            reports.add(baseIds.map((baseId) => ({ baseId, report: { ...report, read: false } })))
        );

        const { rows } = await database.execute("select base_id from reports where id = 'many'");
        expect(rows).toHaveLength(baseIds.length);
    });
});

describe("an open join", () => {
    it("is refused for a member, another world's base, a full alliance and an unknown one", async () => {
        const [leader, second, third, late] = await players(4);
        const allianceId = await allianceWith("open", leader);
        const join = async (player: Player, id = allianceId) =>
            (await player.post("/join", { allianceId: id })).json().error;
        expect(await join(second, crypto.randomUUID())).toBe("UNKNOWN_ALLIANCE");
        expect(await join(leader)).toBe("ALREADY_IN_ALLIANCE");

        // A base as it would be in another world.
        const [world] = await database.select().from(schema.worlds);
        const elsewhere = { ...world, id: crypto.randomUUID(), number: 1_000_000, name: "Far" };
        await database.insert(schema.worlds).values(elsewhere);
        const homeOf = (worldId: string) =>
            database.execute(
                `update bases set home_world_id = '${worldId}' where id = '${late.id}'`
            );
        await homeOf(elsewhere.id);
        expect(await join(late)).toBe("WRONG_WORLD");
        await homeOf(world.id);

        expect(await join(second)).toBeUndefined();
        expect(await join(third)).toBeUndefined();
        expect(await join(late)).toBe("ALLIANCE_FULL");
        expect(await memberIds(app, allianceId, leader)).toHaveLength(SIZE);
    });

    it("waits out the cooldown, and finds the lowest rank full", async () => {
        const strict = await startApp(await postgres.createDatabase(), {
            allianceCooldownSeconds: 60,
            allianceRanks: [{ id: "member", cap: 1 }, { id: "senior" }],
        });
        onTestFinished(() => strict.close());
        const [leader, first, second] = await players(3, strict);
        const allianceId = await allianceWith("open", leader);
        expect((await first.post("/join", { allianceId })).statusCode).toBe(200);
        expect((await second.post("/join", { allianceId })).json().error).toBe("RANK_FULL");

        await first.post("/leave");
        now = addSeconds(now, 59);
        expect((await first.post("/join", { allianceId })).json().error).toBe("ALLIANCE_COOLDOWN");
        now = addSeconds(now, 1);
        expect((await first.post("/join", { allianceId })).statusCode).toBe(200);
    });

    it("sent twice with one key joins once and gets the same answer", async () => {
        const [leader, joining] = await players(2);
        const allianceId = await allianceWith("open", leader);
        const send = () =>
            app.inject({
                method: "POST",
                url: `/bases/${joining.id}/alliance/join`,
                headers: { ...joining.headers, "idempotency-key": key },
                payload: { allianceId },
            });
        const key = crypto.randomUUID();

        const [first, second] = [await send(), await send()];

        expect(second.statusCode).toBe(200);
        expect(second.headers["idempotent-replayed"]).toBe("true");
        expect(second.json()).toEqual(first.json());
        expect(await leader.reports("alliance.memberJoined")).toHaveLength(1);
    });
});

/** Files `count` reports about something else for the player, all of them now. */
const fileOthers = (player: { id: string }, count: number) =>
    new PgUnitOfWork(database).run(({ reports }) =>
        reports.add(
            Array.from({ length: count }, (_, index) => ({
                baseId: player.id,
                report: {
                    id: `other-${index}`,
                    type: "test.other",
                    at: now,
                    payload: {},
                    read: false,
                },
            }))
        )
    );

const inboxOf = ({ id }: { id: string }) =>
    new PgUnitOfWork(database).run(({ reports }) => reports.inbox(id));

const pruneReports = () =>
    new PgUnitOfWork(database).run(({ reports }) => pruneHiddenReports(reports));

/** How many queries it takes to replace a report in this many inboxes. */
const queriesFor = async (members: number) => {
    const baseIds = Array.from({ length: members }, () => crypto.randomUUID());
    const report = { id: "many", type: "test.many", at: now, payload: { key: "a" } };
    const client = await database.$client.connect();
    const query = vi.spyOn(client, "query");
    client.release();
    // The pool hands out the connection that came back last.
    await new PgUnitOfWork(database).run(({ reports }) =>
        reports.replace(baseIds, { ...report, read: false }, "key")
    );
    const count = query.mock.calls.length;
    query.mockRestore();
    return count;
};

const markAllRead = (player: Player) =>
    app.inject({
        method: "POST",
        url: `/bases/${player.id}/reports/read`,
        headers: player.headers,
        payload: { all: true },
    });

describe("the report of a join", () => {
    it.each([
        {
            way: "request",
            join: async (joining: Player, leader: Player, allianceId: string) => {
                await joining.post("/request", { allianceId });
                return leader.post("/approve", { baseId: joining.id });
            },
        },
        {
            way: "open",
            join: async (joining: Player, _: Player, allianceId: string) =>
                joining.post("/join", { allianceId }),
        },
        {
            way: "invite",
            join: async (joining: Player, leader: Player, allianceId: string) => {
                await leader.post("/sent-invites", { baseId: joining.id });
                return joining.post("/invites/accept", { allianceId });
            },
        },
    ])("made again and again by $way pushes no other out of an inbox", async ({ way, join }) => {
        const [leader, joining] = await players(2);
        const allianceId = await allianceWith("open", leader);
        await fileOthers(leader, KEPT_REPORTS - 1);

        for (let round = 0; round < 3; round += 1) {
            now = addSeconds(now, 1);
            expect((await join(joining, leader, allianceId)).statusCode).toBe(200);
            expect(await leader.reports("alliance.memberJoined")).toEqual([
                joinReport(allianceId, joining.id, way),
            ]);
            await markAllRead(leader);
            await joining.post("/leave");
            await pruneReports();
        }

        expect(await leader.reports("test.other")).toHaveLength(KEPT_REPORTS - 1);
        expect(await joining.reports("alliance.memberJoined")).toHaveLength(1);
    });

    it("is one per base that joined, also when two join at once", async () => {
        const [leader, first, second] = await players(3);
        const allianceId = await allianceWith("open", leader);
        await fileOthers(leader, KEPT_REPORTS - 2);

        for (let round = 0; round < 2; round += 1) {
            now = addSeconds(now, 1);
            const answers = await inAllianceLockOrder(
                database,
                allianceId,
                [first, second].map((joining) => () => joining.post("/join", { allianceId }))
            );
            expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
            await pruneReports();
            for (const joining of [first, second]) {
                await joining.post("/leave");
            }
        }

        const told = await leader.reports("alliance.memberJoined");
        expect(told).toHaveLength(2);
        expect(new Set(told.map(({ payload }) => payload.baseId))).toEqual(
            new Set([first.id, second.id])
        );
        expect(await leader.reports("test.other")).toHaveLength(KEPT_REPORTS - 2);
    });

    it("shows the newest ten, however many bases join and leave", async () => {
        const [leader, ...joining] = await players(KEPT_REPEATED_REPORTS + 3);
        const allianceId = await allianceWith("open", leader);
        await fileOthers(leader, KEPT_REPORTS - KEPT_REPEATED_REPORTS);
        const pairs = Array.from({ length: joining.length / 2 }, (_, index) =>
            joining.slice(2 * index, 2 * index + 2)
        );
        expect(pairs.flat()).toHaveLength(KEPT_REPEATED_REPORTS + 2);

        // Two at once each time.
        for (const pair of pairs) {
            now = addSeconds(now, 1);
            const answers = await inAllianceLockOrder(
                database,
                allianceId,
                pair.map((base) => () => base.post("/join", { allianceId }))
            );
            expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
            await pruneReports();
            for (const base of pair) {
                await base.post("/leave");
            }
        }

        const told = await leader.reports("alliance.memberJoined");
        expect(told).toHaveLength(KEPT_REPEATED_REPORTS);
        expect(new Set(told.map(({ payload }) => payload.baseId))).toEqual(
            new Set(joining.slice(2).map(({ id }) => id))
        );
        expect(await leader.reports("test.other")).toHaveLength(
            KEPT_REPORTS - KEPT_REPEATED_REPORTS
        );
    });

    it("is one, and the newest, when a base moves to another alliance with a member", async () => {
        const [leader, other, moving, joining] = await players(4);
        const alliances = [await allianceWith("open", leader), await allianceWith("open", other)];
        for (const allianceId of alliances) {
            now = addSeconds(now, 1);
            await moving.post("/join", { allianceId });
            await joining.post("/join", { allianceId });
            await joining.post("/leave");
            await moving.post("/leave");
        }

        const told = await moving.reports("alliance.memberJoined");
        expect(told.filter(({ payload }) => payload.baseId === joining.id)).toEqual([
            joinReport(alliances[1], joining.id, "open"),
        ]);
    });

    it.each([
        { does: "waits while a reader marks the old one read", reader: true },
        { does: "doesn't wait while maintenance deletes the old one", reader: false },
    ])("$does, and is there unread", async ({ reader }) => {
        const [leader, joining] = await players(2);
        const allianceId = await allianceWith("open", leader);
        await joining.post("/join", { allianceId });
        await joining.post("/leave");
        now = addSeconds(now, 1);
        // Maintenance only deletes a report that the inbox hides.
        await fileOthers(leader, reader ? KEPT_REPORTS - 1 : KEPT_REPORTS);
        now = addSeconds(now, 1);

        const joined = Promise.withResolvers<number>();
        await new PgUnitOfWork(database).run(async ({ reports }) => {
            await (reader ? reports.markRead(leader.id, "all") : pruneHiddenReports(reports));
            void joining
                .post("/join", { allianceId })
                .then(({ statusCode }) => joined.resolve(statusCode), joined.reject);
            if (reader) {
                await expectSessions(
                    database,
                    `wait_event_type = 'Lock' and query like 'delete from "reports"%'`,
                    1
                );
            } else {
                await joined.promise;
            }
        });

        expect(await joined.promise).toBe(200);
        const inbox = await inboxOf(leader);
        expect(inbox).toHaveLength(KEPT_REPORTS);
        expect(inbox[0]).toMatchObject({ type: "alliance.memberJoined", at: now, read: false });
        expect(inbox.filter(({ type }) => type === "alliance.memberJoined")).toHaveLength(1);
    });

    it("stays unread for a reader who marks all while it is being filed", async () => {
        const [leader, joining] = await players(2);
        const allianceId = await allianceWith("open", leader);
        await joining.post("/join", { allianceId });
        await fileOthers(leader, 2);
        const report = memberJoinedReport({
            reportId: crypto.randomUUID(),
            allianceId,
            baseId: joining.id,
            joinedBy: "open",
            at: addSeconds(now, 1),
        });

        const marked = Promise.withResolvers<number>();
        await new PgUnitOfWork(database).run(async ({ reports }) => {
            await reports.replace([leader.id, joining.id], report, "baseId");
            void markAllRead(leader).then(
                ({ statusCode }) => marked.resolve(statusCode),
                marked.reject
            );
            await expectSessions(
                database,
                `wait_event_type = 'Lock' and query like 'update "reports"%'`,
                1
            );
        });

        expect(await marked.promise).toBe(200);
        const [newest, ...others] = await inboxOf(leader);
        expect(newest).toEqual(report);
        expect(others.map(({ read }) => read)).toEqual([true, true]);
    });

    it("leaves every inbox full when maintenance runs meanwhile", async () => {
        const [shown, hidden] = [crypto.randomUUID(), crypto.randomUUID()];
        const joinedId = crypto.randomUUID();
        const joinAt = (at: Date) =>
            memberJoinedReport({
                reportId: crypto.randomUUID(),
                allianceId: crypto.randomUUID(),
                baseId: joinedId,
                joinedBy: "open",
                at,
            });
        // One inbox shows the join and hides another report, the other hides the join.
        await new PgUnitOfWork(database).run(async ({ reports }) => {
            await reports.add([
                { baseId: shown, report: joinAt(addSeconds(now, 1)) },
                { baseId: hidden, report: joinAt(addSeconds(now, -1)) },
            ]);
        });
        await fileOthers({ id: shown }, KEPT_REPORTS);
        await fileOthers({ id: hidden }, KEPT_REPORTS);
        const report = joinAt(addSeconds(now, 2));

        await new PgUnitOfWork(database).run(async ({ reports }) => {
            await reports.replace([shown, hidden], report, "baseId");
            await pruneReports();
        });
        await pruneReports();

        for (const id of [shown, hidden]) {
            const inbox = await inboxOf({ id });
            expect(inbox).toHaveLength(KEPT_REPORTS);
            expect(inbox[0]).toEqual(report);
            expect(inbox.filter(({ type }) => type === "alliance.memberJoined")).toHaveLength(1);
        }
    });

    it("is dated in each inbox no earlier than the one before it", async () => {
        const [leader, joining, member] = await players(3);
        const allianceId = await allianceWith("open", leader);
        const first = now;
        await joining.post("/join", { allianceId });
        await joining.post("/leave");
        // The next requests reach a server whose clock is behind.
        now = addSeconds(now, -2);
        onTestFinished(() => void (now = first));
        await member.post("/join", { allianceId });

        expect((await joining.post("/join", { allianceId })).statusCode).toBe(200);

        const datesFor = async (player: Player) =>
            (await player.reports("alliance.memberJoined"))
                .filter(({ payload }) => payload.baseId === joining.id)
                .map(({ at }) => at);
        expect(await datesFor(leader)).toEqual([first.toISOString()]);
        expect(await datesFor(member)).toEqual([now.toISOString()]);
    });

    it("takes as many queries for a hundred members as for one", async () => {
        const alone = await queriesFor(1);

        expect(alone).toBeGreaterThan(1);
        expect(await queriesFor(100)).toBe(alone);
    });

    it("reads only what the inboxes show, however many reports they hide", async () => {
        const baseIds = Array.from({ length: 100 }, () => crypto.randomUUID());
        await database.execute(`
            insert into reports (base_id, id, type, at, payload, read)
            select base_id, 'old-' || number, 'test.old',
                timestamptz '${now.toISOString()}' - number * interval '1 minute',
                '{"key": "a"}', false
            from generate_series(1, 1000) number,
                unnest('{${baseIds.join()}}'::uuid[]) base_id
        `);
        // Most inboxes hold little, so Postgres expects little in these too.
        await database.execute(`
            insert into reports (base_id, id, type, at, payload, read)
            select gen_random_uuid(), 'few', 'test.few', now(), '{}', false
            from generate_series(1, 100000)
        `);
        await database.execute("vacuum analyze reports");
        const rowsRead = async () => {
            // The pool hands out the connection that came back last, so this one's reads count.
            await database.execute("select pg_stat_force_next_flush()");
            const { rows } = await database.execute<{ count: number }>(`
                select (seq_tup_read + idx_tup_fetch)::int as count
                from pg_stat_user_tables where relname = 'reports'
            `);
            return rows[0].count;
        };
        const report = { id: "new", type: "test.new", at: now, payload: { key: "a" }, read: false };
        const before = await rowsRead();

        await new PgUnitOfWork(database).run(({ reports }) =>
            reports.replace(baseIds, report, "key")
        );

        const read = (await rowsRead()) - before;
        expect(read).toBeGreaterThan(0);
        expect(read).toBeLessThanOrEqual(KEPT_REPORTS * baseIds.length);
    });

    it("looks into each inbox once, also when Postgres takes the table for empty", async () => {
        const url = await postgres.createDatabase();
        const db = connectForTest(url);
        await runMigrations(db);
        const baseIds = Array.from({ length: 20 }, () => crypto.randomUUID());
        // An analyze during a bulk load, such as a restore, sees its pages but none of its rows.
        await db.transaction(async (load) => {
            await load.execute(`
                insert into reports (base_id, id, type, at, payload, read)
                select base_id, 'old-' || number, 'test.old', now(), '{"key": "a"}', false
                from generate_series(1, 150) number, unnest('{${baseIds.join()}}'::uuid[]) base_id
            `);
            await db.execute("analyze reports");
        });
        const rowsRead = async () => {
            await db.execute("select pg_stat_force_next_flush()");
            const { rows } = await db.execute<{ count: number }>(`
                select (seq_tup_read + idx_tup_fetch)::int as count
                from pg_stat_user_tables where relname = 'reports'
            `);
            return rows[0].count;
        };
        const report = { id: "new", type: "test.new", at: now, payload: { key: "a" }, read: false };
        const before = await rowsRead();

        await new PgUnitOfWork(db).run(({ reports }) => reports.replace(baseIds, report, "key"));

        // The whole table once at most, and what the inboxes show.
        expect((await rowsRead()) - before).toBeLessThanOrEqual((150 + KEPT_REPORTS) * 20);
    });
});

describe("at the same moment", () => {
    it("two bases want the last place: the first gets it", async () => {
        const [leader, member, first, second] = await players(4);
        const allianceId = await allianceWith("open", leader, member);

        const [joined, refused] = await inAllianceLockOrder(database, allianceId, [
            () => first.post("/join", { allianceId }),
            () => second.post("/join", { allianceId }),
        ]);

        expect(joined.statusCode).toBe(200);
        expect(refused.json().error).toBe("ALLIANCE_FULL");
        expect(await memberIds(app, allianceId, leader)).toEqual(
            [leader.id, member.id, first.id].toSorted()
        );
    });

    it("an approval and an open join want the last place: the first gets it", async () => {
        const [leader, member, asking, joining] = await players(4);
        const allianceId = await allianceWith("open", leader, member);
        await asking.post("/request", { allianceId });

        const [joined, refused] = await inAllianceLockOrder(database, allianceId, [
            () => joining.post("/join", { allianceId }),
            () => leader.post("/approve", { baseId: asking.id }),
        ]);

        expect(joined.statusCode).toBe(200);
        expect(refused.json().error).toBe("ALLIANCE_FULL");
        expect(await standing(asking)).toEqual({ allianceId: null, askedId: allianceId });
    });

    it("one base joins two alliances: it ends up in one", async () => {
        const [leader, other, joining] = await players(3);
        const alliances = [await allianceWith("open", leader), await allianceWith("open", other)];

        // Each holds its own alliance and waits for the base.
        const answers = await behindBaseLock(database, joining.id, () =>
            alliances.map(async (allianceId) => joining.post("/join", { allianceId }))
        );

        const won = answers.findIndex(({ statusCode }) => statusCode === 200);
        expect(won).not.toBe(-1);
        expect(answers[1 - won].json().error).toBe("ALREADY_IN_ALLIANCE");
        expect(await standing(joining)).toEqual({ allianceId: alliances[won], askedId: null });
    });

    it.each(["request", "join"])("a %s waits for the closing, and is refused", async (path) => {
        const [leader, joining] = await players(2);
        const allianceId = await allianceWith("open", leader);

        const [closed, refused] = await inAllianceLockOrder(database, allianceId, [
            () => setPolicy(leader, "closed"),
            () => joining.post(`/${path}`, { allianceId }),
        ]);

        expect(closed.statusCode).toBe(200);
        expect(refused.json().error).toBe("ALLIANCE_CLOSED");
        expect(await standing(joining)).toEqual({ allianceId: null, askedId: null });
    });

    it("the closing waits for a request, and drops it", async () => {
        const [leader, asking] = await players(2);
        const allianceId = await allianceOf(leader);

        const answers = await inAllianceLockOrder(database, allianceId, [
            () => asking.post("/request", { allianceId }),
            () => setPolicy(leader, "closed"),
        ]);

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        expect(await standing(asking)).toEqual({ allianceId: null, askedId: null });
        expect(await asking.reports("alliance.requestDropped")).toHaveLength(1);
    });

    it("an approval after the closing finds no request, and one before it lets the base in", async () => {
        const [leader, gatekeeper, asking] = await players(3);
        const allianceId = await allianceOf(leader, gatekeeper);
        await leader.post("/rank", { baseId: gatekeeper.id, rankId: "gatekeeper" });
        const close = () => setPolicy(leader, "closed");
        const approve = () => gatekeeper.post("/approve", { baseId: asking.id });
        await asking.post("/request", { allianceId });

        const [, refused] = await inAllianceLockOrder(database, allianceId, [close, approve]);

        expect(refused.json().error).toBe("UNKNOWN_REQUEST");
        expect(await asking.reports("alliance.requestDropped")).toHaveLength(1);

        await setPolicy(leader, "request");
        await asking.post("/request", { allianceId });
        const [approved] = await inAllianceLockOrder(database, allianceId, [approve, close]);

        expect(approved.statusCode).toBe(200);
        expect(await standing(asking)).toEqual({ allianceId, askedId: null });
        expect(await asking.reports("alliance.requestDropped")).toHaveLength(1);
    });

    it("the closing leaves a request that is moving to another alliance alone", async () => {
        const [leader, other, asking] = await players(3);
        const [allianceId, otherAlliance] = [await allianceOf(leader), await allianceOf(other)];
        await asking.post("/request", { allianceId });

        const closing = Promise.withResolvers<number>();
        await new PgUnitOfWork(database).run(async ({ alliances }) => {
            const request = { baseId: asking.id, allianceId: otherAlliance, requestedAt: now };
            await alliances.saveRequest(request);
            void setPolicy(leader, "closed").then(
                ({ statusCode }) => closing.resolve(statusCode),
                closing.reject
            );
            await expectSessions(
                database,
                `wait_event_type = 'Lock' and query like 'delete from "alliance_join_requests"%'`,
                1
            );
        });

        expect(await closing.promise).toBe(200);
        expect(await standing(asking)).toEqual({ allianceId: null, askedId: otherAlliance });
        expect(await asking.reports("alliance.requestDropped")).toEqual([]);
    });

    it("an open join waits for a disband, and finds no alliance", async () => {
        const [leader, joining] = await players(2);
        const allianceId = await allianceWith("open", leader);

        const [disbanded, refused] = await inAllianceLockOrder(database, allianceId, [
            () => leader.post("/disband"),
            () => joining.post("/join", { allianceId }),
        ]);

        expect(disbanded.statusCode).toBe(200);
        expect(refused.json().error).toBe("UNKNOWN_ALLIANCE");
        expect(await standing(joining)).toEqual({ allianceId: null, askedId: null });
    });
});
