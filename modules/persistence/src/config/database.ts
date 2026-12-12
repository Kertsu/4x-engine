import { fileURLToPath } from "node:url";

import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "../schema.js";

export type Db = NodePgDatabase<typeof schema>;

/** A connection or an open transaction; repositories work on either. */
export type Executor = Pick<Db, "select" | "insert" | "update" | "delete" | "execute">;

export type Connection = { db: Db; close: () => Promise<void> };

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Opens a connection pool to the database at `url`; `close` ends it. */
export function connect(url: string): Connection {
    const pool = new Pool({ connectionString: url });

    return { db: drizzle(pool, { schema }), close: () => pool.end() };
}

/** Applies every migration in `drizzle/` that the database hasn't run yet. */
export async function runMigrations(db: Db): Promise<void> {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}
