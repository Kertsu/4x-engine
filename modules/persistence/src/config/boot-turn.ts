import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Client, type Pool } from "pg";

/**
 * Runs `work` of a booting server while holding the advisory lock `key`, so servers starting
 * together take turns. Works on a connection of its own, outside the pool, because no time limit
 * may apply to it: a server must be able to wait for its turn however long the others take.
 */
export async function takeBootTurn<T>(
    pool: Pool,
    key: number,
    work: (connection: NodePgDatabase) => Promise<T>
): Promise<T> {
    // The lock belongs to a connection, so one connection takes it and does all the work.
    const client = new Client({ ...pool.options, connectionTimeoutMillis: 0 });
    // Losing it fails the query, which is enough. Without a listener it would end the process.
    client.on("error", () => {});
    try {
        await client.connect();
        const connection = drizzle(client);
        await connection.execute(sql`select pg_advisory_lock(${key})`);

        return await work(connection);
    } finally {
        // Closing the connection frees the lock, even after a failure that left it unusable.
        await client.end();
    }
}
