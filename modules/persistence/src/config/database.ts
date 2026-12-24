import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { MS_PER_SECOND } from "@4x-engine/core";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import { MigrationErrors } from "../error/migration-errors.js";
import { limitReached } from "../error/postgres-errors.js";
import { readJournal } from "../migration/migration-journal.js";
import * as schema from "../schema.js";
import { MIGRATION_LOCK, WORK_LOCK } from "./advisory-locks.js";
import { takeBootTurn } from "./boot-turn.js";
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
 * take turns, and the later ones find nothing to do.
 *
 * With one to apply, it first waits until no unit of work runs, and the next ones wait for all of
 * it: they run in one transaction, so without that, a request that holds a lock which a later one
 * needs could wait for a table that an earlier one changed.
 *
 * Throws `MIGRATION_SKIPPED` when the database never ran a migration that Drizzle passed over.
 */
export async function runMigrations(db: Db): Promise<void> {
    await takeBootTurn(db.$client, MIGRATION_LOCK, async (connection) => {
        if (await hasNewMigration(connection)) {
            await stopWork(connection);
        }
        await migrate(connection, { migrationsFolder: MIGRATIONS_FOLDER });
        await requireNoSkippedMigration(connection);
    });
}

/** Every request that arrives during a try waits as long, so keep it short; as long a pause. */
const WORK_LOCK_TRY_MS = MS_PER_SECOND;

/** Takes the lock of all work alone, until the connection closes at the end of the turn. */
async function stopWork(connection: NodePgDatabase): Promise<void> {
    const limitTo = (ms: number) =>
        connection.execute(sql`select set_config('lock_timeout', ${String(ms)}, false)`);
    await limitTo(WORK_LOCK_TRY_MS);
    for (;;) {
        try {
            await connection.execute(sql`select pg_advisory_lock(${WORK_LOCK})`);
            break;
        } catch (error) {
            if (limitReached(error) !== "lock_limit") {
                throw error;
            }
            await setTimeout(WORK_LOCK_TRY_MS);
        }
    }
    await limitTo(0);
}

/** Whether Drizzle will run one: it goes by the last one that the database recorded. */
async function hasNewMigration(connection: NodePgDatabase): Promise<boolean> {
    const {
        rows: [{ exists }],
    } = await connection.execute<{ exists: boolean }>(
        sql`select to_regclass('drizzle.__drizzle_migrations') is not null as exists`
    );
    const recorded = exists ? await recordedTimes(connection) : [];

    return readJournal(MIGRATIONS_FOLDER).some(({ when }) =>
        recorded.every((createdAt) => createdAt < when)
    );
}

async function recordedTimes(connection: NodePgDatabase): Promise<Array<number>> {
    const { rows } = await connection.execute<{ created_at: string }>(
        sql`select created_at from drizzle.__drizzle_migrations`
    );
    return rows.map((row) => Number(row.created_at));
}

/**
 * Compares by `created_at`, the journal's `when`, because that is what Drizzle itself goes by. The
 * hash also changes when an old file is edited, which isn't a skip. Extra rows are fine: a newer
 * server has already migrated.
 */
async function requireNoSkippedMigration(connection: NodePgDatabase): Promise<void> {
    const recorded = new Set(await recordedTimes(connection));

    const skipped = readJournal(MIGRATIONS_FOLDER).filter(({ when }) => !recorded.has(when));
    if (skipped.length > 0) {
        const names = skipped.map(({ tag }) => tag).join(", ");
        throw MigrationErrors.MIGRATION_SKIPPED(`MIGRATION_SKIPPED: ${names}`);
    }
}
