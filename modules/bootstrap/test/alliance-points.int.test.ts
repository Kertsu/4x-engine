import { addSeconds, SECONDS_PER_HOUR } from "@4x-engine/core";
import { openFirstWorld, PgUnitOfWork, runMigrations } from "@4x-engine/persistence";
import { afterAll, beforeAll, expect, it } from "vitest";

import { connectForTest, startPostgres } from "./test-database.js";

const now = new Date("2026-06-01T00:00:00Z");

/** A big alliance: each settle of a member reads what all the others gave. */
const MEMBERS = 100;

/** Windows the alliance scored in, ended within the last day. */
const RECENT_WINDOWS = 5;

/**
 * Finished events of the past. Before the fix, Postgres read all of them for each settle until
 * there were about 30,000.
 */
const OLD_RESULTS = 10_000;

/** What a read of the recent windows may touch: their own results, and nothing old. */
const MOST_RESULTS_READ = RECENT_WINDOWS;

type PlanNode = {
    "Relation Name"?: string;
    "Actual Rows": number;
    "Actual Loops": number;
    "Rows Removed by Filter"?: number;
    "Rows Removed by Index Recheck"?: number;
    Plans?: Array<PlanNode>;
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

it("reads only the results of recent windows for a big alliance's totals", async () => {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    await openFirstWorld(setup, addSeconds(now, -365 * 24 * SECONDS_PER_HOUR));
    const { allianceId, memberId } = await insertBigAlliance(setup);
    await setup.execute(`
        insert into event_results
            (window_id, template_id, starts_at, ends_at, created_at, claim_ends_at, finalized_at)
        select gen_random_uuid()::text, 'gather-sprint', ended_at, ended_at, ended_at, ended_at, ended_at
        from (
            select i, timestamptz '${now.toISOString()}' - interval '30 days'
                - i * interval '1 hour' as ended_at
            from generate_series(1, ${OLD_RESULTS}) i
        ) as old;
        analyze;
    `);
    await sendAnalyzedPlansAsNotices(setup);

    const { database, plans } = connectRecordingPlans(databaseUrl);
    const totals = await new PgUnitOfWork(database).run(({ events }) =>
        events.alliancePoints({
            allianceIds: [allianceId],
            endedSince: addSeconds(now, -24 * SECONDS_PER_HOUR),
            claimableSince: now,
            exceptBaseId: memberId,
        })
    );

    // Two of the recent windows are finalised.
    expect(totals).toHaveLength(RECENT_WINDOWS - 2);
    expect(totals.map(({ points }) => points)).toEqual(
        Array.from({ length: RECENT_WINDOWS - 2 }, () => MEMBERS - 1)
    );
    const resultsRead = plans
        .flatMap(nodesOf)
        .filter((node) => node["Relation Name"] === "event_results")
        .reduce((total, node) => total + rowsRead(node), 0);
    expect(resultsRead).toBeLessThanOrEqual(MOST_RESULTS_READ);
}, 120_000);

/**
 * An alliance of MEMBERS bases, each with a point in RECENT_WINDOWS windows. Two of those are
 * finalised, without the alliance in their rankings.
 */
async function insertBigAlliance(database: ReturnType<typeof connectForTest>) {
    const allianceId = crypto.randomUUID();
    const windowEnd = (index: number) => addSeconds(now, -(index + 1) * SECONDS_PER_HOUR);
    await database.execute(`
        create table members as
            select gen_random_uuid() as id, i from generate_series(1, ${MEMBERS}) i;
        insert into accounts (id, name, created_at)
            select id, 'member', timestamptz '${now.toISOString()}' from members;
        insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
                resources_at, buildings, x, y, version)
            select id, id, (select id from worlds), (select id from worlds), 'member ' || i, '{}',
                timestamptz '${now.toISOString()}', '{}', i * 3, 0, 1
            from members;
        insert into alliances (id, world_id, name, leader_base_id, created_at)
            select '${allianceId}', (select id from worlds), 'big', (select id from members
                where i = 1), timestamptz '${now.toISOString()}';
        insert into alliance_memberships (base_id, alliance_id, joined_at)
            select id, '${allianceId}', timestamptz '${now.toISOString()}' from members;
    `);
    for (let index = 0; index < RECENT_WINDOWS; index++) {
        const windowId = crypto.randomUUID();
        const endsAt = windowEnd(index).toISOString();
        await database.execute(`
            insert into event_windows (id, template_id, starts_at, ends_at, created_at)
            values ('${windowId}', 'gather-sprint', timestamptz '${endsAt}' - interval '1 hour',
                '${endsAt}', '${endsAt}');
            insert into event_progress (base_id, window_id, points, delivered)
                select id, '${windowId}', 1, false from members;
            insert into event_alliance_points
                    (base_id, window_id, alliance_id, window_ends_at, points)
                select id, '${windowId}', '${allianceId}', '${endsAt}', 1 from members;
        `);
        if (index >= RECENT_WINDOWS - 2) {
            await database.execute(`
                insert into event_results (window_id, template_id, starts_at, ends_at,
                        created_at, claim_ends_at, finalized_at)
                values ('${windowId}', 'gather-sprint', timestamptz '${endsAt}' - interval '1 hour',
                    '${endsAt}', '${endsAt}', '${endsAt}', '${endsAt}');
            `);
        }
    }
    const { rows } = await database.execute<{ id: string }>("select id from members where i = 1");

    return { allianceId, memberId: rows[0].id };
}

function nodesOf(plan: PlanNode): Array<PlanNode> {
    return [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
}

/** The rows a scan looked at, kept or not, over all its loops. */
function rowsRead(node: PlanNode): number {
    const perLoop =
        node["Actual Rows"] +
        (node["Rows Removed by Filter"] ?? 0) +
        (node["Rows Removed by Index Recheck"] ?? 0);

    return perLoop * node["Actual Loops"];
}

/** Every later connection gets the plan Postgres used for each query, with what it read. */
async function sendAnalyzedPlansAsNotices(database: ReturnType<typeof connectForTest>) {
    const name = new URL(database.$client.options.connectionString!).pathname.slice(1);
    await database.execute(`
        alter database ${name} set session_preload_libraries = 'auto_explain';
        alter database ${name} set auto_explain.log_min_duration = 0;
        alter database ${name} set auto_explain.log_analyze = true;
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
