import type { Connection } from "@4x-engine/persistence";

import { connectForTest } from "./test-database.js";

export type PlanNode = {
    "Node Type": string;
    "Relation Name"?: string;
    "Index Name"?: string;
    "Index Cond"?: string;
    "Actual Rows"?: number;
    "Actual Loops"?: number;
    "Rows Removed by Filter"?: number;
    Plans?: Array<PlanNode>;
};

/** The plan's steps, from its top down. */
export function nodesOf(plan: PlanNode): Array<PlanNode> {
    return [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
}

/**
 * Every later connection gets the plan Postgres used for each of its queries as a notice, with
 * the rows each step read when `analyze` is on.
 */
export async function sendPlansAsNotices(
    database: Connection["db"],
    { analyze = false }: { analyze?: boolean } = {}
) {
    const name = new URL(database.$client.options.connectionString!).pathname.slice(1);
    await database.execute(`
        alter database ${name} set session_preload_libraries = 'auto_explain';
        alter database ${name} set auto_explain.log_min_duration = 0;
        alter database ${name} set auto_explain.log_level = 'notice';
        alter database ${name} set auto_explain.log_format = 'json';
        alter database ${name} set auto_explain.log_analyze = ${analyze ? "on" : "off"};
    `);
}

/** A connection of the test, and the plans of what it runs (see sendPlansAsNotices). */
export function connectRecordingPlans(databaseUrl: string) {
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
