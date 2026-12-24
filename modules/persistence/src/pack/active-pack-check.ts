import { compareClocks, type ClockComparison } from "@4x-engine/core";
import { sql } from "drizzle-orm";
import { Pool, type PoolClient } from "pg";

import { DATABASE_TIME_MS, readClocks, type ClockLimit } from "../clock/clock-check.js";
import type { DatabaseLimits } from "../config/database-limits.js";
import type { Db } from "../config/database.js";
import { packVersions } from "../schema.js";
import { destroyConnection, inTransaction } from "../unit-of-work/pg-transaction.js";

/** What a check found. */
export type ActivePackAnswer = {
    /** Whether the server's pack is the database's active one. */
    isActive: boolean;
    /** How the server's clock compares with the database's; null without a limit for it. */
    clock: ClockComparison | null;
};

export type ActivePackCheck = {
    /**
     * Asks the database both in one small query, under the ordinary limits. Throws `SERVER_BUSY`
     * when it can't be reached or doesn't answer in time.
     */
    ask: () => Promise<ActivePackAnswer>;
    /** Ends a check in progress at once, which then throws, and closes the connection. */
    close: () => Promise<void>;
};

/**
 * Checks whether the pack with this full `hash` is still the database's active one and, with
 * `clockLimit`, whether the server's clock is still near enough to the database's. On a pool of
 * one connection of its own, opened like `db`'s, because the answer must come while requests hold
 * every connection of `db`, and while the server's background work holds its one for a long step.
 * The pool opens a new connection when the last one was lost.
 */
export function openActivePackCheck(
    db: Db,
    hash: string,
    limits: DatabaseLimits,
    clockLimit?: ClockLimit
): ActivePackCheck {
    const pool = new Pool({ ...db.$client.options, max: 1 });
    // Without a listener a lost idle connection ends the process. The next check reports it.
    pool.on("error", () => {});
    const connections = new Set<PoolClient>();
    pool.on("connect", (client) => void connections.add(client));
    pool.on("remove", (client) => void connections.delete(client));

    return {
        ask: () =>
            inTransaction(pool, limits, async (executor) => {
                const askNow = async () => {
                    const { rows } = await executor.execute<{
                        isActive: boolean;
                        databaseMs: number;
                    }>(sql`
                        select ${DATABASE_TIME_MS} as "databaseMs", exists (
                            select from ${packVersions}
                            where ${packVersions.hash} = ${hash} and ${packVersions.active}
                        ) as "isActive"
                    `);
                    return rows[0];
                };
                if (!clockLimit) {
                    return { isActive: (await askNow()).isActive, clock: null };
                }

                // Around the question alone: the wait for a connection says nothing about a clock.
                const { answer, reading } = await readClocks(clockLimit.clock, askNow);
                return {
                    isActive: answer.isActive,
                    clock: compareClocks(reading, clockLimit.maxDifferenceMs),
                };
            }),
        close: () => {
            // A check that waits for a database that doesn't answer would hold this up.
            for (const client of connections) {
                destroyConnection(client);
            }

            return pool.end();
        },
    };
}
