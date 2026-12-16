import { fileURLToPath } from "node:url";

import { MS_PER_SECOND } from "@4x-engine/core";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, Pool } from "pg";

import { MigrationErrors } from "../error/migration-errors.js";
import { readJournal } from "../migration/migration-journal.js";
import * as schema from "../schema.js";
import { MIGRATION_LOCK } from "./advisory-locks.js";
import { DEFAULT_DATABASE_LIMITS, DEFAULT_POOL_SIZE } from "./database-limits.js";

export type Db = NodePgDatabase<typeof schema> & { $client: Pool };

/** A connection or an open transaction; repositories work on either. */
export type Executor = Pick<Db, "select" | "insert" | "update" | "delete" | "execute">;

export type Connection = { db: Db; close: () => Promise<void> };

export type ConnectOptions = {
    poolSize?: number;
    /** How long to wait for a connection. The other limits belong to each unit of work. */
    connectionMs?: number;
    /** Told when a connection nobody was using is lost. The pool has already dropped it. */
    onIdleConnectionLost?: (error: Error) => void;
};

/** A silent connection is probed after this long, so one whose network died is noticed. */
const KEEP_ALIVE_DELAY_MS = 10 * MS_PER_SECOND;

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Opens a connection pool to the database at `url`; `close` ends it. */
export function connect(
    url: string,
    {
        poolSize = DEFAULT_POOL_SIZE,
        connectionMs = DEFAULT_DATABASE_LIMITS.connectionMs,
        onIdleConnectionLost = () => {},
    }: ConnectOptions = {}
): Connection {
    const pool = new Pool({
        connectionString: url,
        max: poolSize,
        connectionTimeoutMillis: connectionMs,
        keepAlive: true,
        keepAliveInitialDelayMillis: KEEP_ALIVE_DELAY_MS,
    });
    // Node ends the process over an "error" event nobody listens to. This one is only about idle
    // connections; a unit of work listens to the one it uses.
    pool.on("error", onIdleConnectionLost);

    return { db: drizzle(pool, { schema }), close: () => pool.end() };
}

/**
 * Applies every migration in `drizzle/` that the database hasn't run yet. Servers starting together
 * take turns, and the later ones find nothing to do. Works on a connection of its own, outside the
 * pool, because no time limit may apply to it.
 *
 * Throws `MIGRATION_SKIPPED` when the database never ran a migration that Drizzle passed over.
 */
export async function runMigrations(db: Db): Promise<void> {
    // The lock belongs to a connection, so one connection takes it and does all the work.
    const client = new Client({ ...db.$client.options, connectionTimeoutMillis: 0 });
    // Losing it fails the query, which is enough. Without a listener it would end the process.
    client.on("error", () => {});
    try {
        await client.connect();
        const connection = drizzle(client);
        await connection.execute(sql`select pg_advisory_lock(${MIGRATION_LOCK})`);

        await migrate(connection, { migrationsFolder: MIGRATIONS_FOLDER });
        await requireNoSkippedMigration(connection);
    } finally {
        // Closing the connection frees the lock, even after a failure that left it unusable.
        await client.end();
    }
}

/**
 * Compares by `created_at`, the journal's `when`, because that is what Drizzle itself goes by. The
 * hash also changes when an old file is edited, which isn't a skip. Extra rows are fine: a newer
 * server has already migrated.
 */
async function requireNoSkippedMigration(connection: NodePgDatabase): Promise<void> {
    const { rows } = await connection.execute<{ created_at: string }>(
        sql`select created_at from drizzle.__drizzle_migrations`
    );
    const recorded = new Set(rows.map((row) => Number(row.created_at)));

    const skipped = readJournal(MIGRATIONS_FOLDER).filter(({ when }) => !recorded.has(when));
    if (skipped.length > 0) {
        const names = skipped.map(({ tag }) => tag).join(", ");
        throw MigrationErrors.MIGRATION_SKIPPED(`MIGRATION_SKIPPED: ${names}`);
    }
}
