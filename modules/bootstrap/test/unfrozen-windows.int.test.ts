import { openFirstWorld, PgUnitOfWork, runMigrations } from "@4x-engine/persistence";
import { afterAll, beforeAll, expect, it } from "vitest";

import { connectForTest, startPostgres } from "./test-database.js";

const now = new Date("2026-06-01T00:00:00Z");

/** Windows with points, as many as a year of hourly events leaves while players are away. */
const WINDOWS = 5_000;

/** Bases with points in each window. */
const SCORERS = 40;

/** Windows among them without a result yet. */
const UNFROZEN = 10;

type PlanNode = {
    "Node Type": string;
    "Relation Name"?: string;
    "Actual Rows": number;
    "Actual Loops": number;
    "Rows Removed by Filter"?: number;
    Plans?: Array<PlanNode>;
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

it("finds the windows with points and no result by one index entry each", async () => {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    await openFirstWorld(setup, now);
    await setup.execute(`
        create table scorers as select gen_random_uuid() as id, i from generate_series(1, ${SCORERS}) i;
        insert into accounts (id, name, created_at)
            select id, 'p', timestamptz '${now.toISOString()}' from scorers;
        insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
                resources_at, buildings, x, y, version)
            select id, id, (select id from worlds), (select id from worlds), 'base ' || i, '{}',
                timestamptz '${now.toISOString()}', '{}', i * 3, 0, 1
            from scorers;
        create table windows as
            select 'schedule:' || i as id, timestamptz '${now.toISOString()}'
                - i * interval '1 hour' as ended_at, i
            from generate_series(1, ${WINDOWS}) i;
        insert into event_progress (base_id, window_id, points, delivered, window_template_id,
                window_starts_at, window_ends_at, window_created_at)
            select scorers.id, windows.id, 1, true, 'gather-race', ended_at, ended_at, ended_at
            from scorers, windows;
        insert into event_results (window_id, template_id, starts_at, ends_at, created_at,
                claim_ends_at, finalized_at)
            select id, 'gather-race', ended_at, ended_at, ended_at, ended_at, ended_at
            from windows where i > ${UNFROZEN};
        analyze;
    `);
    await sendAnalyzedPlansAsNotices(setup);

    const { database, plans } = connectRecordingPlans(databaseUrl);
    const started = performance.now();
    const unfrozen = await new PgUnitOfWork(database).run(({ events }) => events.unfrozenWindows());
    const milliseconds = performance.now() - started;

    expect(unfrozen.map(({ windowId }) => windowId).toSorted()).toEqual(
        Array.from({ length: UNFROZEN }, (_, index) => `schedule:${index + 1}`).toSorted()
    );
    const nodes = plans.flatMap(nodesOf);
    const progress = nodes.filter((node) => node["Relation Name"] === "event_progress");
    expect(progress.map((node) => node["Node Type"])).not.toContain("Seq Scan");
    // One entry per window walked, and one for the end of each unfrozen one.
    const read = progress.reduce((total, node) => total + rowsRead(node), 0);
    expect(read).toBeLessThanOrEqual(2 * WINDOWS + 2 * UNFROZEN);
    // 200,000 rows of progress; about 40 ms here.
    expect(milliseconds).toBeLessThan(2000);
}, 120_000);

function nodesOf(plan: PlanNode): Array<PlanNode> {
    return [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
}

/** The rows a scan looked at, kept or not, over all its loops. */
function rowsRead(node: PlanNode): number {
    return (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"];
}

/** Every later connection gets the plan Postgres used for each query, with what it read. */
async function sendAnalyzedPlansAsNotices(database: ReturnType<typeof connectForTest>) {
    const name = new URL(database.$client.options.connectionString!).pathname.slice(1);
    await database.execute(`
        alter database ${name} set session_preload_libraries = 'auto_explain';
        alter database ${name} set auto_explain.log_min_duration = 0;
        alter database ${name} set auto_explain.log_analyze = true;
        alter database ${name} set auto_explain.log_nested_statements = true;
        alter database ${name} set auto_explain.log_level = 'notice';
        alter database ${name} set auto_explain.log_format = 'json';
    `);
}

function connectRecordingPlans(databaseUrl: string) {
    const database = connectForTest(databaseUrl);
    const plans: Array<PlanNode> = [];
    database.$client.on("connect", (client) =>
        client.on("notice", ({ message = "" }) => {
            if (message.startsWith("duration: ")) {
                plans.push(JSON.parse(message.slice(message.indexOf("{"))).Plan);
            }
        })
    );

    return { database, plans };
}
