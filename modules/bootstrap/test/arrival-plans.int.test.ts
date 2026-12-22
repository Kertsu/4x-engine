import { randomUUID } from "node:crypto";

import { endOf, scheduleArrival, type FailureGroup } from "@4x-engine/core";
import { PgUnitOfWork, runMigrations, type Connection } from "@4x-engine/persistence";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { connectForTest, startPostgres } from "./test-database.js";

// Stopping a container that holds this much data can take longer than the default.
vi.setConfig({ hookTimeout: 60_000 });

/** Enough that Postgres reads a table in full only when no index fits the query. */
const ROWS = 50_000;

/** Arrivals of two kinds, of which one has failing ones. */
const FAILING_ROWS = 100_000;

/** As many arrivals as a busy world may have waiting, for the check every base read makes. */
const MANY_ROWS = 100_000;

/** Due arrivals of one base, waiting one after the other. */
const CHAIN = 20_000;

/** Due arrivals at one map point, each of a base of its own. */
const AT_POINT = 100_000;

const start = new Date("2026-01-01T00:00:00Z");

type PlanNode = {
    "Node Type": string;
    /** "SubPlan" for a subquery that runs for each row. */
    "Parent Relationship"?: string;
    /** With `analyze`, the rows one loop returned, on average. */
    "Actual Rows"?: number;
    /** With `analyze`, how often it ran, and the rows its filter removed in all. */
    "Actual Loops"?: number;
    "Rows Removed by Filter"?: number;
    "Relation Name"?: string;
    "Index Name"?: string;
    Plans?: Array<PlanNode>;
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

it("finds due, earlier and overdue arrivals through their indexes", async () => {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    const { baseId, pointWorldId } = await insertArrivals(setup);
    await sendPlansAsNotices(setup);
    const { database, plans } = connectRecordingPlans(databaseUrl);
    const unitOfWork = new PgUnitOfWork(database);
    // Half of them are due; one minute's worth of them, about 70, is a backlog.
    const now = new Date(start.getTime() + (ROWS / 2) * 1000);

    const queries = {
        due: () =>
            unitOfWork.run(({ arrivals }) =>
                arrivals.due({ now, kinds: ["test"], skipIds: [], limit: 100 })
            ),
        earlier: () =>
            unitOfWork.run(({ arrivals }) =>
                arrivals.hasEarlier(
                    scheduleArrival({
                        id: randomUUID(),
                        kind: "test",
                        stage: "base",
                        dueAt: now,
                        baseIds: [baseId],
                        point: { worldId: pointWorldId, pointId: "spawn:7" },
                        detailId: null,
                    }),
                    { baseIds: [baseId], points: [] }
                )
            ),
        overdue: () =>
            unitOfWork.run(({ arrivals }) =>
                arrivals.overdueInvolving(
                    { baseIds: [baseId], points: [{ worldId: pointWorldId, pointId: "spawn:7" }] },
                    endOf(now),
                    100
                )
            ),
    };
    /** The indexes each one has to use, besides reading no table in full. */
    const indexes: Record<keyof typeof queries, Array<string>> = {
        // Takes them in order, and asks for each whether something earlier holds it back.
        due: ["arrivals_fresh_idx", "arrival_bases_order_idx", "arrivals_point_idx"],
        earlier: ["arrival_bases_order_idx", "arrivals_point_idx"],
        overdue: ["arrival_bases_order_idx", "arrivals_point_idx"],
    };

    for (const name of ["due", "earlier", "overdue"] as const) {
        const query = queries[name];
        plans.length = 0;
        await query();
        const nodes = plans.flatMap(nodesOf);
        const printed = `${name}: ${JSON.stringify(plans, null, 1)}`;

        expect(nodes.length, printed).toBeGreaterThan(0);
        expect(
            nodes.filter((node) => node["Node Type"] === "Seq Scan"),
            printed
        ).toEqual([]);
        expect(
            nodes.map((node) => node["Index Name"]),
            printed
        ).toEqual(expect.arrayContaining(indexes[name]));
    }
}, 120_000);

it("asks each due arrival of a long chain of one base only for its first earlier one", async () => {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    const baseId = randomUUID();
    await insertChain(setup, baseId, CHAIN);
    const unrelated = scheduleArrival({
        id: randomUUID(),
        kind: "test",
        stage: "base",
        dueAt: new Date(start.getTime() + (CHAIN + 1) * 1000),
        baseIds: [randomUUID()],
        point: null,
        detailId: null,
    });
    await new PgUnitOfWork(setup).run(({ arrivals }) => arrivals.add(unrelated));
    await setup.execute("analyze arrivals; analyze arrival_bases");
    await sendPlansAsNotices(setup, { analyze: true });
    const { database, plans } = connectRecordingPlans(databaseUrl);
    const now = new Date(start.getTime() + (CHAIN + 10) * 1000);

    const due = await new PgUnitOfWork(database).run(({ arrivals }) =>
        arrivals.due({ now, kinds: ["test"], skipIds: [], limit: 100 })
    );

    // The chain's first, and the unrelated one, which waits for none of them.
    expect(due.map(({ id }) => id)).toEqual([expect.any(String), unrelated.id]);
    const nodes = plans.flatMap(nodesOf);
    const printed = JSON.stringify(plans, null, 1);
    const probes = nodes.filter((node) => node["Index Name"] === "arrival_bases_order_idx");
    expect(probes.length, printed).toBeGreaterThan(0);
    // Each arrival held back reads its first earlier one and stops.
    for (const probe of probes) {
        expect(probe["Actual Rows"], printed).toBeLessThanOrEqual(1);
    }
    expect(
        nodes.filter((node) => node["Node Type"] === "Seq Scan"),
        printed
    ).toEqual([]);
}, 120_000);

it("asks each due arrival at a busy map point only for the point's first one", async () => {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    const worldId = randomUUID();
    await setup.execute(`
        insert into arrivals (id, kind, rank, due_at, world_id, point_id)
            select md5('at point ' || n)::uuid, 'test', 50,
                timestamptz '${start.toISOString()}' + n * interval '1 millisecond',
                '${worldId}', 'spawn:busy'
            from generate_series(1, ${AT_POINT}) n;
        insert into arrival_bases (arrival_id, base_id, due_at, rank)
            select md5('at point ' || n)::uuid, md5('base ' || n)::uuid,
                timestamptz '${start.toISOString()}' + n * interval '1 millisecond', 50
            from generate_series(1, ${AT_POINT}) n;
    `);
    const unrelated = scheduleArrival({
        id: randomUUID(),
        kind: "test",
        stage: "base",
        dueAt: new Date(start.getTime() + AT_POINT + 1),
        baseIds: [randomUUID()],
        point: null,
        detailId: null,
    });
    await new PgUnitOfWork(setup).run(({ arrivals }) => arrivals.add(unrelated));
    // With statistics, Postgres would rather join the point's arrivals with themselves.
    await setup.execute("analyze arrivals; analyze arrival_bases");
    await sendPlansAsNotices(setup, { analyze: true });
    const { database, plans } = connectRecordingPlans(databaseUrl);
    const now = new Date(start.getTime() + AT_POINT + 10);

    // With the ordinary limits, so a search that takes too long fails here.
    const due = await new PgUnitOfWork(database).run(({ arrivals }) =>
        arrivals.due({ now, kinds: ["test"], skipIds: [], limit: 100 })
    );

    expect(due.map(({ id }) => id)).toEqual([expect.any(String), unrelated.id]);
    const nodes = plans.flatMap(nodesOf);
    const printed = JSON.stringify(plans, null, 1);
    expect(
        nodes.filter((node) => /Join|Seq Scan/.test(node["Node Type"])),
        printed
    ).toEqual([]);
    // Each one asks for the first of its point and of its base, and reads one row for that.
    const probes = nodes.filter((node) => node["Parent Relationship"] === "SubPlan");
    expect(probes.length, printed).toBeGreaterThan(0);
    for (const probe of probes) {
        expect(probe["Actual Rows"], printed).toBeLessThanOrEqual(1);
    }
}, 300_000);

it("finds the arrivals that never failed, those whose next try has come, and a kind's failing ones through their indexes, at 100,000 arrivals", async () => {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    // Every other one of the kind "test", of which the first 11,500 fail: due ahead of all the
    // others, and resting, all but the first 1,500, whose next try has come. Of the kind "other",
    // 1,500 failed briefly, and their next try has come too.
    const now = new Date(start.getTime() + FAILING_ROWS * 1000);
    await insertFailing(setup, now);
    await sendPlansAsNotices(setup, { analyze: true });
    const { database, plans } = connectRecordingPlans(databaseUrl);
    const unitOfWork = new PgUnitOfWork(database);
    const dueQuery = { now, kinds: ["test", "other"], skipIds: [], limit: 100 };

    /**
     * Runs the query, and checks that it reads no table in full, uses `index`, and reads no more
     * rows of `arrivals` than `rows`, besides the one-row probes of what holds each back.
     */
    async function planned<T>(query: () => Promise<T>, index: string, rows: number): Promise<T> {
        plans.length = 0;
        const result = await query();
        const nodes = plans.flatMap(nodesOf);
        const printed = `${index}: ${JSON.stringify(plans, null, 1)}`;
        expect(nodes.length, printed).toBeGreaterThan(0);
        expect(
            nodes.filter((node) => node["Node Type"] === "Seq Scan"),
            printed
        ).toEqual([]);
        expect(
            nodes.map((node) => node["Index Name"]),
            printed
        ).toContain(index);
        expect(
            plans.map(rowsRead).reduce((sum, read) => sum + read, 0),
            printed
        ).toBeLessThanOrEqual(rows);
        return result;
    }

    // As a failure counts the others.
    const failing = await planned(
        () => unitOfWork.run(({ arrivals }) => arrivals.countFailing("test", randomUUID())),
        "arrivals_retry_idx",
        RESTING + RETRYING
    );
    expect(failing).toBe(RESTING + RETRYING);
    // Those that never failed, past the 13,000 that did.
    const fresh = await planned(
        () => unitOfWork.run(({ arrivals }) => arrivals.due(dueQuery)),
        "arrivals_fresh_idx",
        100
    );
    expect(fresh).toHaveLength(100);
    expect(fresh.every(({ failure }) => failure === null)).toBe(true);
    // Those whose next try has come, of each queue in order: as many as it returns, once from the
    // index and once as rows, not all 1,500 of each that are due, nor any of the others that failed.
    const retries = await planned(
        () => unitOfWork.run(({ arrivals }) => arrivals.dueRetries(dueQuery)),
        "arrivals_retry_idx",
        2 * 200
    );
    const failures = (group: FailureGroup) =>
        retries.flatMap(({ failure }) => (failure?.group === group ? [failure.failures] : []));
    expect(retries).toHaveLength(200);
    expect(failures("brief")).toEqual(Array.from({ length: 100 }, () => 2));
    expect(failures("often")).toEqual(Array.from({ length: 100 }, () => 8));
}, 180_000);

it("wakes 10,000 resting arrivals in one update, reading only them, locking only the pause and their rows", async () => {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    const now = new Date(start.getTime() + FAILING_ROWS * 1000);
    await insertFailing(setup, now);
    await sendPlansAsNotices(setup, { analyze: true });
    const { database, plans } = connectRecordingPlans(databaseUrl);

    const started = performance.now();
    const { woken, locks } = await new PgUnitOfWork(database).run(async (repositories) => {
        const count = await repositories.arrivals.wake("test", now, {
            wokenBefore: now,
            pauseEnded: false,
        });
        const db: Connection["db"] = Reflect.get(repositories.accounts, "db");
        const { rows } = await db.execute<{ relation: string; mode: string }>(`
            select relation::regclass::text as relation, mode from pg_locks
            where pid = pg_backend_pid() and locktype = 'relation' and mode <> 'AccessShareLock'
            order by 1, 2
        `);
        return { woken: count, locks: rows };
    });
    const elapsedMs = performance.now() - started;

    // The 10,000 resting: not the 1,500 whose next try has come already.
    expect(woken).toBe(RESTING);
    // With the ordinary limits, in the time of one request or so.
    expect(elapsedMs).toBeLessThan(5_000);
    // Rows of the pause and of arrivals only: no base, nor any other table.
    expect(locks.map(({ relation }) => relation)).toEqual(
        expect.arrayContaining(["arrival_pauses", "arrivals"])
    );
    for (const { relation } of locks) {
        expect(relation).toMatch(/^(arrival_pauses|arrivals|arrivals_.*|arrival_pauses_pkey)$/);
    }
    const nodes = plans.flatMap(nodesOf);
    const printed = JSON.stringify(plans, null, 1);
    expect(
        nodes.filter(
            (node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "arrivals"
        ),
        printed
    ).toEqual([]);
    // The resting rows, each found once and updated once: not the 1,500 due already.
    expect(
        plans.map(rowsRead).reduce((sum, read) => sum + read, 0),
        printed
    ).toBeLessThanOrEqual(2 * RESTING);

    // Then all 11,500 are due: a slice's search for them stays quick.
    plans.length = 0;
    const searched = performance.now();
    const slice = await new PgUnitOfWork(database).run(({ arrivals }) =>
        arrivals.dueRetries({ now, kinds: ["test", "other"], skipIds: [], limit: 20 })
    );
    expect(slice).toHaveLength(40);
    expect(performance.now() - searched).toBeLessThan(1_000);
    const searchPlans = JSON.stringify(plans, null, 1);
    expect(
        plans.flatMap(nodesOf).filter((node) => node["Node Type"] === "Seq Scan"),
        searchPlans
    ).toEqual([]);
    // As many as it returns from the index, and the rows it returns, not the 13,000 that are due.
    expect(
        plans.map(rowsRead).reduce((sum, read) => sum + read, 0),
        searchPlans
    ).toBeLessThanOrEqual(2 * 40);
}, 180_000);

/** How many arrivals insertFailing makes resting, and how many due for their next try. */
const RESTING = 10_000;
const RETRYING = 1_500;

/**
 * FAILING_ROWS arrivals one second apart, every other one of the kind "test", of which the first
 * RESTING + RETRYING failed 8 times, with the kind paused: those whose next try has come first,
 * then those resting until a minute after `now`. Of the others, the first RETRYING failed twice,
 * and their next try has come. Each lists a base of its own.
 */
async function insertFailing(database: Connection["db"], now: Date) {
    await database.execute(`
        insert into arrivals (id, kind, rank, due_at, retry_at, tries, failures, failure_group,
                last_error, first_failed_at, failed_at)
            select md5('arrival ' || n)::uuid, kind, 50,
                timestamptz '${start.toISOString()}' + n * interval '1 second',
                case when failures > 0 then
                    timestamptz '${now.toISOString()}'
                        + case when n <= ${2 * RETRYING} then interval '0' else interval '1 minute' end
                end,
                least(failures, 1), failures,
                case when failures >= 6 then 'often' when failures > 0 then 'brief' end,
                case when failures > 0 then 'Error: broken' end,
                case when failures > 0 then timestamptz '${start.toISOString()}' end,
                case when failures > 0
                    then timestamptz '${now.toISOString()}' - interval '1 minute' end
            from (
                select n, case when n % 2 = 0 then 'test' else 'other' end as kind,
                    case
                        when n % 2 = 0 and n <= ${2 * (RESTING + RETRYING)} then 8
                        when n % 2 = 1 and n <= ${2 * RETRYING} then 2
                        else 0
                    end as failures
                from generate_series(1, ${FAILING_ROWS}) n
            ) numbered;
        insert into arrival_bases (arrival_id, base_id, due_at, rank)
            select id, md5('base ' || id)::uuid, due_at, rank from arrivals;
        insert into arrival_pauses (kind, held_until)
            values ('test', timestamptz '${now.toISOString()}' + interval '15 minutes');
        analyze arrivals;
        analyze arrival_bases;
    `);
}

it(`checks a base for an arrival to catch up with one step into an index, at ${MANY_ROWS} arrivals`, async () => {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    const { baseId } = await insertArrivals(setup, MANY_ROWS);
    await sendPlansAsNotices(setup, { analyze: true });
    const { database, plans } = connectRecordingPlans(databaseUrl);
    const unitOfWork = new PgUnitOfWork(database);

    // What the guard asks for each base a request loads: its first arrival, whenever it is due.
    for (const checked of [baseId, randomUUID()]) {
        plans.length = 0;
        const found = await unitOfWork.run(({ arrivals }) =>
            arrivals.overdueInvolving({ baseIds: [checked], points: [] }, null, 1)
        );

        expect(found).toHaveLength(checked === baseId ? 1 : 0);
        const nodes = plans.flatMap(nodesOf);
        const printed = JSON.stringify(plans, null, 1);
        expect(plans, printed).toHaveLength(1);
        expect(
            nodes.filter((node) => node["Node Type"] === "Seq Scan"),
            printed
        ).toEqual([]);
        const probes = nodes.filter((node) => node["Index Name"] === "arrival_bases_order_idx");
        expect(probes, printed).toHaveLength(1);
        expect(probes[0]["Actual Rows"], printed).toBeLessThanOrEqual(1);
    }
}, 300_000);

/**
 * `rows` arrivals one second apart, each of two bases out of `rows` / 2, and every other one at one
 * of 1000 points; the base looked for has five more of them, an hour apart.
 */
async function insertArrivals(database: Connection["db"], rows = ROWS) {
    const baseId = randomUUID();
    const pointWorldId = randomUUID();
    await database.execute(`
        insert into arrivals (id, kind, rank, due_at, world_id, point_id)
            select md5('arrival ' || n)::uuid, 'test', 50,
                timestamptz '${start.toISOString()}' + n * interval '1 second',
                case when n % 2 = 0 then '${pointWorldId}'::uuid end,
                case when n % 2 = 0 then 'spawn:' || n % 1000 end
            from generate_series(1, ${rows}) n;
        insert into arrival_bases (arrival_id, base_id, due_at, rank)
            select distinct md5('arrival ' || n)::uuid, md5((other % ${rows / 2})::text)::uuid,
                timestamptz '${start.toISOString()}' + n * interval '1 second', 50
            from generate_series(1, ${rows}) n, unnest(array[n, n * 7]) other;
    `);
    await insertChain(database, baseId, 5, 3600);
    await database.execute("analyze arrivals; analyze arrival_bases");

    return { baseId, pointWorldId };
}

/** `count` arrivals of one base, `seconds` apart from `start` on. */
async function insertChain(database: Connection["db"], baseId: string, count: number, seconds = 1) {
    await database.execute(`
        insert into arrivals (id, kind, rank, due_at)
            select md5('${baseId} ' || n)::uuid, 'test', 50,
                timestamptz '${start.toISOString()}' + n * interval '${seconds} seconds'
            from generate_series(1, ${count}) n;
        insert into arrival_bases (arrival_id, base_id, due_at, rank)
            select id, '${baseId}', due_at, rank from arrivals
            where id in (select md5('${baseId} ' || n)::uuid from generate_series(1, ${count}) n);
    `);
}

/**
 * The rows of `arrivals` the plan read outside its subplans, the probes of what holds each one
 * back: those it returned from a scan, and those a scan's filter removed. With `analyze` only.
 */
function rowsRead(plan: PlanNode): number {
    const own =
        plan["Relation Name"] === "arrivals" && /Scan/.test(plan["Node Type"])
            ? ((plan["Actual Rows"] ?? 0) + (plan["Rows Removed by Filter"] ?? 0)) *
              (plan["Actual Loops"] ?? 1)
            : 0;
    return (
        own +
        (plan.Plans ?? [])
            .filter(
                (child) => !["SubPlan", "InitPlan"].includes(child["Parent Relationship"] ?? "")
            )
            .map(rowsRead)
            .reduce((sum, read) => sum + read, 0)
    );
}

function nodesOf(plan: PlanNode): Array<PlanNode> {
    return [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
}

/** Every later connection gets the plan Postgres used for each of its queries as a notice. */
async function sendPlansAsNotices(database: Connection["db"], { analyze = false } = {}) {
    const name = new URL(database.$client.options.connectionString!).pathname.slice(1);
    await database.execute(`
        alter database ${name} set session_preload_libraries = 'auto_explain';
        alter database ${name} set auto_explain.log_min_duration = 0;
        alter database ${name} set auto_explain.log_level = 'notice';
        alter database ${name} set auto_explain.log_format = 'json';
        alter database ${name} set auto_explain.log_analyze = ${analyze ? "on" : "off"};
    `);
}

function connectRecordingPlans(databaseUrl: string) {
    const database = connectForTest(databaseUrl);
    const plans: Array<PlanNode> = [];
    database.$client.on("connect", (client) =>
        client.on("notice", ({ message = "" }) => {
            if (message.startsWith("duration: ")) {
                const { Plan: plan }: { Plan: PlanNode } = JSON.parse(
                    message.slice(message.indexOf("{"))
                );
                // Those of the unit of work itself, such as its work lock, read no table.
                if (JSON.stringify(plan).includes('"arrivals"')) {
                    plans.push(plan);
                }
            }
        })
    );

    return { database, plans };
}
