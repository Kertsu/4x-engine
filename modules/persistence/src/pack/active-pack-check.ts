import { and, eq } from "drizzle-orm";
import { Pool, type PoolClient } from "pg";

import type { DatabaseLimits } from "../config/database-limits.js";
import type { Db } from "../config/database.js";
import { packVersions } from "../schema.js";
import { destroyConnection, inTransaction } from "../unit-of-work/pg-transaction.js";

export type ActivePackCheck = {
    /**
     * Whether `hash` is the database's active pack: one small query, under the ordinary limits.
     * Throws `SERVER_BUSY` when the database can't be reached or doesn't answer in time.
     */
    isActive: () => Promise<boolean>;
    /** Ends a check in progress at once, which then throws, and closes the connection. */
    close: () => Promise<void>;
};

/**
 * Checks whether the pack with this full `hash` is still the database's active one. On a pool of
 * one connection of its own, opened like `db`'s, because the answer must come while requests hold
 * every connection of `db`, and while the server's background work holds its one for a long step.
 * The pool opens a new connection when the last one was lost.
 */
export function openActivePackCheck(db: Db, hash: string, limits: DatabaseLimits): ActivePackCheck {
    const pool = new Pool({ ...db.$client.options, max: 1 });
    // Without a listener a lost idle connection ends the process. The next check reports it.
    pool.on("error", () => {});
    const connections = new Set<PoolClient>();
    pool.on("connect", (client) => void connections.add(client));
    pool.on("remove", (client) => void connections.delete(client));

    return {
        isActive: () =>
            inTransaction(pool, limits, async (executor) => {
                const rows = await executor
                    .select({ hash: packVersions.hash })
                    .from(packVersions)
                    .where(and(eq(packVersions.hash, hash), eq(packVersions.active, true)));

                return rows.length > 0;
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
