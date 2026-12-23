import { MS_PER_SECOND } from "@4x-engine/core";
import { sql, type SQL } from "drizzle-orm";

import type { Executor } from "../config/database.js";

/**
 * How long a post waits for a row that posts take turns on, also behind others that wait, and a
 * copy of an action for the first one: that takes a few milliseconds, so a longer wait means one
 * that hangs, and the others should give up rather than hold their connections.
 */
const BRIEF_WAIT_MS = MS_PER_SECOND;

/**
 * Runs the one statement of `query` with a limit of about a second, on the locks it waits for one
 * after the other and on all of it. The transaction's next statements have the ordinary limits
 * again. When it is over, the statement fails like one over an ordinary limit (SERVER_BUSY).
 */
export async function waitBriefly<Result>(
    db: Executor,
    query: () => PromiseLike<Result>
): Promise<Result> {
    const ordinary = await limits(db);
    await db.execute(limitsOf(briefWait(ordinary.lockMs), briefWait(ordinary.queryMs)));
    const result = await query();
    await db.execute(limitsOf(ordinary.lockMs, ordinary.queryMs));

    return result;
}

/** A limit of at most BRIEF_WAIT_MS: never a longer one than the ordinary, nor none (0). */
function briefWait(ordinaryMs: number): number {
    return ordinaryMs === 0 ? BRIEF_WAIT_MS : Math.min(ordinaryMs, BRIEF_WAIT_MS);
}

/** Sets the limits on one lock and one query for the rest of the transaction. */
function limitsOf(lockMs: number, queryMs: number): SQL {
    return sql.raw(
        `set local lock_timeout = ${Math.round(lockMs)}; set local statement_timeout = ${Math.round(queryMs)}`
    );
}

/** The transaction's limits on one lock and one query, in milliseconds; 0 for none. */
async function limits(db: Executor): Promise<{ lockMs: number; queryMs: number }> {
    const { rows } = await db.execute<{ lockMs: string; queryMs: string }>(sql`
        select extract(epoch from current_setting('lock_timeout')::interval) * 1000 as "lockMs",
            extract(epoch from current_setting('statement_timeout')::interval) * 1000 as "queryMs"
    `);
    return { lockMs: Number(rows[0].lockMs), queryMs: Number(rows[0].queryMs) };
}
