import { fileURLToPath } from "node:url";

import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import { MigrationErrors } from "../error/migration-errors.js";
import { readJournal } from "../migration/migration-journal.js";
import * as schema from "../schema.js";
import { MIGRATION_LOCK } from "./advisory-locks.js";

export type Db = NodePgDatabase<typeof schema> & { $client: Pool };

/** A connection or an open transaction; repositories work on either. */
export type Executor = Pick<Db, "select" | "insert" | "update" | "delete" | "execute">;

export type Connection = { db: Db; close: () => Promise<void> };

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Opens a connection pool to the database at `url`; `close` ends it. */
export function connect(url: string): Connection {
    const pool = new Pool({ connectionString: url });

    return { db: drizzle(pool, { schema }), close: () => pool.end() };
}

/**
 * Applies every migration in `drizzle/` that the database hasn't run yet. Servers starting together
 * take turns, and the later ones find nothing to do.
 *
 * Throws `MIGRATION_SKIPPED` when the database never ran a migration that Drizzle passed over.
 */
export async function runMigrations(db: Db): Promise<void> {
    // The lock belongs to a connection, so one connection takes it and does all the work.
    const client = await db.$client.connect();
    try {
        const connection = drizzle(client);
        await connection.execute(sql`select pg_advisory_lock(${MIGRATION_LOCK})`);

        await migrate(connection, { migrationsFolder: MIGRATIONS_FOLDER });
        await requireNoSkippedMigration(connection);
    } finally {
        // Closing the connection frees the lock, even after a failure that left it unusable.
        client.release(true);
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
