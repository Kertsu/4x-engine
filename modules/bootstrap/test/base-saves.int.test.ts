import { fileURLToPath } from "node:url";

import { addSeconds, KEPT_REPORTS, type Base, type March, type Report } from "@4x-engine/core";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { pruneHiddenReports } from "./report-pruning.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
const start = new Date("2026-01-01T00:00:00Z");

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let database: Connection["db"];
let unitOfWork: PgUnitOfWork;
let app: FastifyInstance;
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    now = start;
    const databaseUrl = await postgres.createDatabase();
    app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        maintenanceToken: "maintenance",
        clock: { now: () => now },
    });
    onTestFinished(() => app.close());
    database = connectForTest(databaseUrl);
    unitOfWork = new PgUnitOfWork(database);
    await database.execute(`
        create table row_writes (id serial, write text);
        create function record_write() returns trigger language plpgsql as $$ begin
            insert into row_writes (write) values (tg_table_name || ' ' || lower(tg_op));
            return null;
        end $$;
    `);
    for (const table of [
        "bases",
        "marches",
        "queue_jobs",
        "base_commanders",
        "reports",
        "analytics_events",
    ]) {
        // After the write, so a row an insert leaves alone because it exists doesn't count.
        await database.execute(`
            create trigger record_write after insert or update or delete on ${table}
                for each row execute function record_write()
        `);
    }
});

/** The rows `work` writes to the tables of a base, such as `["bases update"]`. */
async function writesOf(work: () => Promise<unknown>): Promise<Array<string>> {
    await database.execute("truncate row_writes");
    await work();
    const { rows } = await database.execute<{ write: string }>(
        "select write from row_writes order by write"
    );

    return rows.map((row) => row.write);
}

async function player() {
    const { headers } = await createAccount(app);
    const request = async (method: "GET" | "POST", path: string, payload?: object) => {
        const answer = await app.inject({ method, url: `/bases${path}`, headers, payload });
        expect(answer.statusCode).toBeLessThan(300);

        return answer.json();
    };
    const { id } = await request("POST", "");

    return {
        id: String(id),
        get: (path = "") => request("GET", `/${id}${path}`),
        post: (path: string, payload: object) => request("POST", `/${id}${path}`, payload),
        inbox: async (): Promise<Array<{ id: string; read: boolean }>> =>
            (await request("GET", `/${id}/reports`)).reports,
    };
}

const prune = async () => {
    const answer = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(answer.statusCode).toBe(200);
};

const report = (id: string, at = start): Report => ({
    id,
    type: "test",
    at,
    payload: {},
    read: false,
});

/** `count` reports, one a second from `start`: r00, r01, … */
const reports = (count: number) =>
    Array.from({ length: count }, (_, index) =>
        report(`r${String(index).padStart(2, "0")}`, addSeconds(start, index))
    );

const addReports = (baseId: string, filed: Array<Report>) =>
    unitOfWork.run((repositories) =>
        repositories.reports.add(filed.map((entry) => ({ baseId, report: entry })))
    );

const idsOf = (entries: Array<{ id: string }>) => entries.map(({ id }) => id);

/** Loads the base, changes it and saves it, as a command does. */
const change = (baseId: string, apply: (base: Base) => Base) =>
    unitOfWork.run(async ({ bases }) => {
        await bases.update(apply((await bases.findByIdForUpdate(baseId))!));
    });

const load = async (baseId: string) =>
    (await unitOfWork.run(({ bases }) => bases.findById(baseId)))!;

/** A march that left `seconds` after `start`, with every optional part set. */
const march = (seconds: number): March => ({
    id: crypto.randomUUID(),
    worldId: crypto.randomUUID(),
    spawnId: null,
    encounterId: null,
    level: null,
    targetBaseId: null,
    nodeId: "node-1",
    target: { x: 1, y: 2 },
    army: { "unit-a": 5, "unit-b": 1 },
    modifiers: [{ stat: "atk", percent: 50, when: "attacking" }],
    gather: { loadPercent: 10, speedPercent: 12.5, losses: { "unit-a": 1 } },
    rally: { id: crypto.randomUUID(), launchAt: start, participantBaseIds: [crypto.randomUUID()] },
    startedAt: addSeconds(start, seconds),
    arrivesAt: addSeconds(start, seconds + 60),
    returnsAt: addSeconds(start, seconds + 120),
    result: null,
    returned: false,
});

/** A training job for one unit that ends `seconds` after `start`. */
const job = (unitId: string, seconds: number) => ({
    id: crypto.randomUUID(),
    unitId,
    count: 1,
    startedAt: start,
    endsAt: addSeconds(start, seconds),
});

it("writes one job row and no report row when a build starts with a full inbox", async () => {
    const base = await player();
    await addReports(base.id, reports(KEPT_REPORTS));
    await change(base.id, (loaded) => ({
        ...loaded,
        marches: [{ ...march(0), rally: undefined }],
        trainingQueue: [job("unit-a", 600)],
    }));

    const writes = await writesOf(() => base.post("/builds", { buildingId: "storehouse" }));

    expect(writes).toEqual(["bases update", "queue_jobs insert"]);
    expect(await base.inbox()).toHaveLength(KEPT_REPORTS);
});

it("writes no march, job, commander, report or analytics row when a save changes none", async () => {
    const base = await player();
    await addReports(base.id, reports(3));
    await change(base.id, (loaded) => ({
        ...loaded,
        marches: [{ ...march(0), rally: undefined }],
        trainingQueue: [job("unit-a", 600)],
        commanders: [{ commanderId: "warden", unlockedAt: start, xp: 5, stars: 2 }],
    }));
    now = addSeconds(start, 10);

    // Reading the quests settles the base and always saves it.
    expect(await writesOf(() => base.get("/quests"))).toEqual(["bases update"]);
});

it("keeps a report filed twice once and read, whichever way it is filed again", async () => {
    const base = await player();
    const filed = report("twice");
    await addReports(base.id, [filed]);
    expect((await base.post("/reports/read", { ids: ["twice"] })).reports).toMatchObject([
        { id: "twice", read: true },
    ]);

    const again = { ...filed, type: "changed", payload: { changed: true } };
    const writes = await writesOf(async () => {
        await addReports(base.id, [again, again]);
        await unitOfWork.run(async ({ bases }) => {
            const loaded = (await bases.findByIdForUpdate(base.id))!;
            expect(loaded.reports).toEqual([]);
            await bases.update({ ...loaded, reports: [again] });
        });
    });

    expect(writes).toEqual(["bases update"]);
    expect(await base.inbox()).toEqual([
        { id: "twice", type: "test", at: start.toISOString(), payload: {}, read: true },
    ]);
});

it("marks only the named reports read, then the rest", async () => {
    const base = await player();
    await addReports(base.id, reports(3));

    const some = await writesOf(() =>
        base.post("/reports/read", { ids: ["r00", "r02", "unknown"] })
    );
    expect(some).toEqual(["reports update", "reports update"]);
    expect((await base.inbox()).map(({ read }) => read)).toEqual([true, false, true]);

    const rest = await writesOf(() => base.post("/reports/read", { all: true }));
    expect(rest).toEqual(["reports update"]);
    expect((await base.inbox()).every(({ read }) => read)).toBe(true);
});

it("orders reports of the same time by id, also those one save filed, and numbers each", async () => {
    const base = await player();
    await unitOfWork.run(async ({ bases }) => {
        const loaded = (await bases.findByIdForUpdate(base.id))!;
        const filed = [report("b"), report("later", addSeconds(start, 1)), report("a")];
        await bases.update({ ...loaded, reports: filed });
    });
    await addReports(base.id, [report("c")]);

    expect(idsOf(await base.inbox())).toEqual(["later", "c", "b", "a"]);
    const numbered = await database
        .select({ id: schema.reports.id })
        .from(schema.reports)
        .orderBy(schema.reports.sequence);
    expect(idsOf(numbered)).toEqual(["b", "later", "a", "c"]);
});

it("shows the newest reports, with the higher ids of those at the same time", async () => {
    const base = await player();
    const filed = reports(KEPT_REPORTS + 1);
    await addReports(base.id, [...filed, report("r01-tie", filed[1].at)]);

    expect(idsOf(await base.inbox())).toEqual([...idsOf(filed.slice(2)).toReversed(), "r01-tie"]);
});

it("adds a report to a base another transaction holds, without waiting for it", async () => {
    const base = await player();

    await unitOfWork.run(async ({ bases }) => {
        await bases.lockByIds([base.id]);
        await addReports(base.id, [report("meanwhile")]);
    });

    expect(idsOf(await base.inbox())).toEqual(["meanwhile"]);
});

it("keeps one report when two servers add it at once", async () => {
    const base = await player();
    let second: Promise<void> | undefined;

    await unitOfWork.run(async (repositories) => {
        await repositories.reports.add([{ baseId: base.id, report: report("same") }]);
        second = addReports(base.id, [{ ...report("same"), type: "second" }]);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
    });
    await second;

    expect(await base.inbox()).toMatchObject([{ id: "same", type: "test" }]);
});

/**
 * A fight on a node the holder couldn't see in time: the attacker's march is sent, but not yet
 * committed, while the holder saves its base at a time past the fight. Its march is still
 * gathering when this returns.
 */
async function fightCommittedLate() {
    const [holder, attacker] = [await player(), await player()];
    // Each 2 tiles, so 20 s, from node-1 at (6, 10).
    for (const [base, position] of [
        [holder, { x: 4, y: 10 }],
        [attacker, { x: 8, y: 10 }],
    ] as const) {
        await unitOfWork.run(async ({ bases }) => {
            const loaded = (await bases.findByIdForUpdate(base.id))!;
            await bases.update({ ...loaded, position, units: { "unit-a": 4 } });
        });
    }
    const nodeId = "node-1";
    const held = (await holder.post("/marches", { nodeId, army: { "unit-a": 3 } })).marches[0];
    now = new Date(held.arrivesAt);
    await holder.get();

    await database.execute(`
        create function wait_for_test() returns trigger language plpgsql as $$ begin
            perform pg_advisory_xact_lock(1);
            return null;
        end $$;
        create trigger wait_for_test after insert on arrivals
            for each row when (new.kind = 'node-march') execute function wait_for_test();
    `);
    let sent: Promise<{ marches: Array<{ id: string; arrivesAt: string }> }> | undefined;
    await database.transaction(async (transaction) => {
        await transaction.execute("select pg_advisory_xact_lock(1)");
        sent = attacker.post("/marches", { nodeId, army: { "unit-a": 1 } });
        await expectSessions(database, "wait_event = 'advisory'", 1);
        now = addSeconds(now, 60);
        await holder.post("/builds", { buildingId: "storehouse" });
    });
    const [attack] = (await sent!).marches;
    expect(new Date(attack.arrivesAt).getTime()).toBeLessThan(now.getTime());

    return { holder, held, attack };
}

it("reports a fight on a node that was committed after the holder saved past it", async () => {
    const { holder, held, attack } = await fightCommittedLate();

    expect(await holder.inbox()).toMatchObject([
        { id: attack.id, type: "march.attacked", at: attack.arrivesAt, read: false },
    ]);
    await holder.post("/reports/read", { all: true });
    // Nothing is new, so reading the inbox or the base saves nothing, though it still gathers.
    expect(await writesOf(() => holder.inbox())).toEqual([]);
    expect((await holder.get()).marches).toMatchObject([{ id: held.id, phase: "gathering" }]);

    now = addSeconds(now, 3600);
    expect(await holder.inbox()).toMatchObject([
        { id: held.id, type: "march.gathered", read: false },
        { id: attack.id, type: "march.attacked", read: true },
    ]);
});

it("doesn't report a fight on a node again once maintenance deleted the report", async () => {
    const { holder, held } = await fightCommittedLate();
    expect(await holder.inbox()).toHaveLength(1);
    await database.delete(schema.reports);

    const writes = await writesOf(async () => {
        await holder.inbox();
        await unitOfWork.run(async ({ bases }) => {
            await bases.update((await bases.findByIdForUpdate(holder.id))!);
        });
        await holder.inbox();
    });
    expect(writes).toEqual(["bases update"]);

    now = addSeconds(now, 3600);
    expect(idsOf(await holder.inbox())).toEqual([held.id]);
});

it("deletes the reports an inbox hides, and keeps them hidden when filed again", async () => {
    const [base, other] = [await player(), await player()];
    const filed = reports(KEPT_REPORTS + 3);
    await addReports(base.id, filed);
    await addReports(other.id, filed.slice(3));
    const shown = await base.inbox();
    expect(idsOf(shown)).toEqual(idsOf(filed.slice(3)).toReversed());

    expect(await writesOf(prune)).toEqual(Array(3).fill("reports delete"));
    expect(await base.inbox()).toEqual(shown);
    expect(await other.inbox()).toHaveLength(KEPT_REPORTS);

    // A replay that files a deleted one again doesn't bring it back as unread.
    await addReports(base.id, [filed[0]]);
    expect(await base.inbox()).toEqual(shown);
    expect(await writesOf(prune)).toEqual(["reports delete"]);
});

it("passes over a report that is being marked read, without waiting for it", async () => {
    const base = await player();
    await addReports(base.id, reports(KEPT_REPORTS + 2));

    await unitOfWork.run(async (repositories) => {
        await repositories.reports.markRead(base.id, ["r00"]);
        expect(await unitOfWork.run((others) => pruneHiddenReports(others.reports))).toBe(1);
    });

    expect(await writesOf(prune)).toEqual(["reports delete"]);
});

/** Files `each` reports of long ago for every base, as if maintenance had never run. */
const addBacklog = (baseIds: Array<string>, each: number) =>
    database.execute(`
        insert into reports (base_id, id, type, at, payload, read)
        select base_id, 'old-' || number, 'test.old',
            timestamptz '${start.toISOString()}' - number * interval '1 minute', '{}', false
        from generate_series(1, ${each}) number, unnest('{${baseIds.join()}}'::uuid[]) base_id
    `);

const newIds = (count: number) => Array.from({ length: count }, () => crypto.randomUUID());

/** How many reports each base has left. */
async function reportCounts(baseIds: Array<string>): Promise<Array<number>> {
    const rows = await database.select().from(schema.reports);
    return baseIds.map((id) => rows.filter(({ baseId }) => baseId === id).length);
}

/** As many reports as maintenance deletes in one transaction. */
const BATCH_SIZE = 1000;

it("deletes hidden reports in short transactions, which small inboxes share", async () => {
    const [crowded, small] = [newIds(2), newIds(20)];
    await addBacklog(crowded, KEPT_REPORTS + 2 * BATCH_SIZE + 1);
    await addBacklog(small, KEPT_REPORTS + 1);
    await database.execute(`
        create table deletions (work xid8 default pg_current_xact_id());
        create function note_deletion() returns trigger language plpgsql as
            'begin insert into deletions default values; return null; end';
        create trigger note_deletion after delete on reports
            for each row execute function note_deletion();
    `);

    await prune();

    const { rows } = await database.execute<{ count: number }>(
        "select count(*)::int as count from deletions group by work"
    );
    const counts = rows.map(({ count }) => count);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(2 * (2 * BATCH_SIZE + 1) + 20);
    expect(Math.max(...counts)).toBe(BATCH_SIZE);
    // Three for each crowded inbox, and one for all the others.
    expect(counts).toHaveLength(7);
    expect(new Set(await reportCounts([...crowded, ...small]))).toEqual(new Set([KEPT_REPORTS]));
});

it("deletes every hidden report but those a reader holds, however many there are", async () => {
    const [baseId] = newIds(1);
    await addBacklog([baseId], KEPT_REPORTS + BATCH_SIZE + 5);
    // From both ends, so that the first batch comes upon some, whichever way it goes.
    const held = [1, 2, BATCH_SIZE + 4, BATCH_SIZE + 5].map(
        (index) => `old-${KEPT_REPORTS + index}`
    );

    await unitOfWork.run(async (repositories) => {
        await repositories.reports.markRead(baseId, held);
        await prune();
        expect(await reportCounts([baseId])).toEqual([KEPT_REPORTS + held.length]);
    });

    await prune();
    expect(await reportCounts([baseId])).toEqual([KEPT_REPORTS]);
});

it("keeps to the limit, also when Postgres takes the table for empty", async () => {
    const baseIds = newIds(20);
    // An analyze during a bulk load, such as a restore, sees its pages but none of its rows.
    await database.transaction(async (bulk) => {
        await bulk.execute(`
            insert into reports (base_id, id, type, at, payload, read)
            select base_id, 'old-' || number, 'test.old', now() - number * interval '1 minute',
                '{}', false
            from generate_series(1, 150) number, unnest('{${baseIds.join()}}'::uuid[]) base_id
        `);
        await database.execute("analyze reports");
    });

    const removed = await unitOfWork.run((repositories) =>
        repositories.reports.pruneHidden(baseIds, BATCH_SIZE)
    );

    expect(removed).toBe(BATCH_SIZE);
});

it("reads little more than the batch it deletes from a crowded inbox", async () => {
    const [baseId] = newIds(1);
    await addBacklog([baseId], 20 * BATCH_SIZE);
    // Most inboxes hold little, so Postgres expects little in this one too.
    await database.execute(`
        insert into reports (base_id, id, type, at, payload, read)
        select gen_random_uuid(), 'few', 'test.few', now(), '{}', false
        from generate_series(1, 50000)
    `);
    // Without a vacuum, or a read of the whole inbox could come from its index and not count.
    await database.execute("analyze reports");
    const rowsRead = async () => {
        // The pool hands out the connection that came back last, so this one's reads count.
        await database.execute("select pg_stat_force_next_flush()");
        const { rows } = await database.execute<{ count: number }>(`
            select (seq_tup_read + idx_tup_fetch)::int as count
            from pg_stat_user_tables where relname = 'reports'
        `);
        return rows[0].count;
    };
    const before = await rowsRead();

    const removed = await unitOfWork.run(({ reports: repository }) =>
        repository.pruneHidden([baseId], BATCH_SIZE)
    );

    expect(removed).toBe(BATCH_SIZE);
    // Each deleted row is found once by the inbox's index and once by its key, and the last one
    // shown takes a few more.
    expect((await rowsRead()) - before).toBeLessThan(3 * BATCH_SIZE);
});

it("writes only the marches that changed, and keeps their order", async () => {
    const base = await player();
    const [first, second, third] = [march(0), march(1), march(2)];
    expect(
        await writesOf(() => change(base.id, (loaded) => ({ ...loaded, marches: [first, second] })))
    ).toEqual(["bases update", "marches insert", "marches insert"]);
    expect((await load(base.id)).marches).toEqual([first, second]);

    expect(await writesOf(() => change(base.id, (loaded) => loaded))).toEqual(["bases update"]);

    const landed: March = {
        ...second,
        result: { outcome: "gathered", gathered: { beta: 3 }, losses: {} },
    };
    const writes = await writesOf(() =>
        change(base.id, (loaded) => ({ ...loaded, marches: [landed, third] }))
    );
    expect(writes).toEqual(["bases update", "marches delete", "marches insert", "marches update"]);
    expect((await load(base.id)).marches).toEqual([landed, third]);
});

it("saves every change when a base is saved twice in one transaction", async () => {
    const base = await player();
    const [first, second] = [march(0), march(1)];
    const recalled = { ...first, returned: true };

    await unitOfWork.run(async ({ bases }) => {
        const loaded = (await bases.findByIdForUpdate(base.id))!;
        await bases.update({ ...loaded, marches: [first, second] });
        // Back to what was loaded for the second march, and changed again for the first.
        await bases.update({ ...loaded, version: loaded.version + 1, marches: [recalled] });
    });

    expect((await load(base.id)).marches).toEqual([recalled]);
});

it("keeps when a base was founded, and when it first acted against another", async () => {
    const { id } = await player();
    const savedBase = () => unitOfWork.run(({ bases }) => bases.findById(id));
    expect(await savedBase()).toMatchObject({
        foundedAt: start,
        beginnerProtectionForfeitedAt: null,
    });

    const beginnerProtectionForfeitedAt = addSeconds(start, 5);
    await unitOfWork.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({ ...base, beginnerProtectionForfeitedAt });
    });
    expect(await savedBase()).toMatchObject({ foundedAt: start, beginnerProtectionForfeitedAt });
});

/** What a query does, and to which table when it changes one: `update bases`. */
const kindOf = (query: string) =>
    /select|(update|insert into|delete from) \\"\w+/.exec(query)?.[0].replace('\\"', "");

const own = (commanders: Base["commanders"]) => (base: Base) => ({ ...base, commanders });

it("writes only the commanders that are new, with no query to read them, and never deletes one", async () => {
    const { id } = await player();
    const [warden, beetle, moth] = ["warden", "beetle", "moth"].map((commanderId, index) => ({
        commanderId,
        unlockedAt: addSeconds(start, index),
        xp: index * 10,
        stars: index + 1,
    }));
    expect((await load(id)).commanders).toEqual([]);

    expect(await writesOf(() => change(id, own([warden, beetle])))).toEqual([
        "base_commanders insert",
        "base_commanders insert",
        "bases update",
    ]);
    expect((await load(id)).commanders).toEqual([warden, beetle]);

    // The pool gives out the connection that came back last.
    const client = await database.$client.connect();
    const queries = vi.spyOn(client, "query");
    client.release();
    const onCommanders = async (work: () => Promise<unknown>) => {
        queries.mockClear();
        await work();
        return queries.mock.calls
            .map(([query]: Array<unknown>) => JSON.stringify(query))
            .flatMap((query) => (query.includes("base_commanders") ? [kindOf(query)] : []));
    };
    // Beside the base's own row, in the query that locks and the one that saves it.
    expect(await onCommanders(() => load(id))).toEqual(["select"]);
    expect(await onCommanders(() => change(id, (base) => base))).toEqual([
        "select",
        "update bases",
    ]);
    expect(await onCommanders(() => change(id, own([warden, beetle, moth])))).toEqual([
        "select",
        "update bases",
        "insert into base_commanders",
    ]);

    // Only an account's deletion takes one away.
    expect(await writesOf(() => change(id, own([])))).toEqual(["bases update"]);
    expect((await load(id)).commanders).toEqual([warden, beetle, moth]);
});

it("writes only the commanders whose experience or stars changed, in one query", async () => {
    const { id } = await player();
    const [warden, beetle, moth] = ["warden", "beetle", "moth"].map((commanderId, index) => ({
        commanderId,
        unlockedAt: addSeconds(start, index),
        xp: 0,
        stars: 1,
    }));
    await change(id, own([warden, beetle]));

    const trained = { ...warden, xp: Number.MAX_SAFE_INTEGER };
    expect(await writesOf(() => change(id, own([trained, beetle])))).toEqual([
        "base_commanders update",
        "bases update",
    ]);
    expect((await load(id)).commanders).toEqual([trained, beetle]);

    const raised = { ...beetle, stars: 2 };
    expect(await writesOf(() => change(id, own([trained, raised, moth])))).toEqual([
        "base_commanders insert",
        "base_commanders update",
        "bases update",
    ]);
    expect((await load(id)).commanders).toEqual([trained, raised, moth]);

    const client = await database.$client.connect();
    const queries = vi.spyOn(client, "query");
    client.release();
    await change(id, own([warden, beetle, moth]));
    const writes = queries.mock.calls
        .map(([query]: Array<unknown>) => JSON.stringify(query))
        .filter((query) => query.includes('insert into \\"base_commanders'));
    expect(writes).toHaveLength(1);
    expect((await load(id)).commanders).toEqual([warden, beetle, moth]);
});

it("starts a commander that a server of the version before adds without experience", async () => {
    const { id } = await player();
    await database.execute(`
        insert into base_commanders (base_id, commander_id, unlocked_at)
        values ('${id}', 'warden', '${start.toISOString()}')
    `);

    expect((await load(id)).commanders).toEqual([
        { commanderId: "warden", unlockedAt: start, xp: 0, stars: 1 },
    ]);
});

it("saves a commander once when the base that got it is saved twice", async () => {
    const { id } = await player();
    const warden = { commanderId: "warden", unlockedAt: start, xp: 0, stars: 1 };

    await unitOfWork.run(async ({ bases }) => {
        const base = { ...(await bases.findByIdForUpdate(id))!, commanders: [warden] };
        await bases.update(base);
        await bases.update({ ...base, version: base.version + 1 });
    });

    expect((await load(id)).commanders).toEqual([warden]);
});

it("compares with the saved rows, not with the base it was given to change", async () => {
    const base = await player();
    const sent = march(0);
    await change(base.id, (loaded) => ({ ...loaded, marches: [sent] }));

    await change(base.id, (loaded) => {
        // Changed in place, so the loaded base no longer shows what was saved.
        loaded.marches[0].army["unit-a"] = 1;
        return loaded;
    });

    expect((await load(base.id)).marches[0].army).toEqual({ "unit-a": 1, "unit-b": 1 });
});

it("keeps the order of a queue through an end in the middle and a new job", async () => {
    const base = await player();
    const queue = async () => (await load(base.id)).trainingQueue;
    await change(base.id, (loaded) => ({
        ...loaded,
        trainingQueue: [job("a", 500), job("b", 100), job("c", 400)],
    }));
    const [first, , third] = await queue();
    const added = job("d", 300);

    const writes = await writesOf(() =>
        change(base.id, (loaded) => ({
            ...loaded,
            trainingQueue: [loaded.trainingQueue[0], loaded.trainingQueue[2], added],
        }))
    );

    expect(writes).toEqual(["bases update", "queue_jobs delete", "queue_jobs insert"]);
    expect(await queue()).toEqual([first, third, added]);

    // In front of the others: their order changes, so they have to move.
    await change(base.id, (loaded) => ({
        ...loaded,
        trainingQueue: [job("e", 200), ...loaded.trainingQueue],
    }));
    expect((await queue()).map(({ unitId }) => unitId)).toEqual(["e", "a", "c", "d"]);
});

it("keeps the level of every instance of a building, and shows them", async () => {
    const owner = await player();
    const buildings = { "alpha-producer": [2, 0, 1], storehouse: [0], processor: [] };
    await change(owner.id, (base) => ({ ...base, buildings }));

    expect((await load(owner.id)).buildings).toEqual(buildings);
    expect(await owner.get()).toMatchObject({
        // The view has an entry for the one slot the pack gives each building.
        buildings: { ...buildings, processor: [0] },
        // A producer at level 2 and one at level 1: 720 + 360 an hour.
        resources: { alpha: { perHour: 1080 } },
    });
});

it("keeps the jobs of two queues apart", async () => {
    const base = await player();
    const healing = job("wounded", 200);
    await change(base.id, (loaded) => ({
        ...loaded,
        trainingQueue: [job("a", 100)],
        healQueue: [healing],
    }));

    const writes = await writesOf(() =>
        change(base.id, (loaded) => ({ ...loaded, trainingQueue: [] }))
    );

    expect(writes).toEqual(["bases update", "queue_jobs delete"]);
    expect((await load(base.id)).healQueue).toMatchObject([healing]);
});

it("speeds up the job asked for, and writes only that one", async () => {
    const base = await player();
    await change(base.id, (loaded) => ({
        ...loaded,
        items: { "speedup-1m": 2 },
        trainingQueue: [job("a", 100), job("b", 200), job("c", 300)],
    }));
    await change(base.id, (loaded) => ({
        ...loaded,
        trainingQueue: loaded.trainingQueue.toSpliced(0, 1),
    }));
    const [first, second] = (await load(base.id)).trainingQueue;

    const writes = await writesOf(() =>
        base.post("/items/speedup-1m/use", { target: { queue: "training", jobId: second.id } })
    );

    // The use is an item.used fact, so analytics gets its row too.
    expect(writes).toEqual(["analytics_events insert", "bases update", "queue_jobs update"]);
    expect((await load(base.id)).trainingQueue).toEqual([
        first,
        { ...second, endsAt: addSeconds(start, 240) },
    ]);
});
