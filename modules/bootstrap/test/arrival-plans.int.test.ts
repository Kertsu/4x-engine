import { randomUUID } from "node:crypto";

import { scheduleArrival } from "@4x-engine/core";
import { PgUnitOfWork, runMigrations, type Connection } from "@4x-engine/persistence";
import { afterAll, beforeAll, expect, it } from "vitest";

import { connectForTest, startPostgres } from "./test-database.js";

/** Enough that Postgres reads a table in full only when no index fits the query. */
const ROWS = 50_000;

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
                    now,
                    100
                )
            ),
    };
    /** The indexes each one has to use, besides reading no table in full. */
    const indexes: Record<keyof typeof queries, Array<string>> = {
        // Takes them in order, and asks for each whether something earlier holds it back.
        due: ["arrivals_due_idx", "arrival_bases_order_idx", "arrivals_point_idx"],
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

/**
 * ROWS arrivals one second apart, each of two bases out of ROWS / 2, and every other one at one of
 * 1000 points; the base looked for has five more of them.
 */
async function insertArrivals(database: Connection["db"]) {
    const baseId = randomUUID();
    const pointWorldId = randomUUID();
    await database.execute(`
        insert into arrivals (id, kind, rank, due_at, world_id, point_id)
            select md5('arrival ' || n)::uuid, 'test', 50,
                timestamptz '${start.toISOString()}' + n * interval '1 second',
                case when n % 2 = 0 then '${pointWorldId}'::uuid end,
                case when n % 2 = 0 then 'spawn:' || n % 1000 end
            from generate_series(1, ${ROWS}) n;
        insert into arrival_bases (arrival_id, base_id, due_at, rank)
            select distinct md5('arrival ' || n)::uuid, md5((other % ${ROWS / 2})::text)::uuid,
                timestamptz '${start.toISOString()}' + n * interval '1 second', 50
            from generate_series(1, ${ROWS}) n, unnest(array[n, n * 7]) other;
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
