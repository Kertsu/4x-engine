import type { BootedPack, PackShape } from "@4x-engine/core";
import { sql } from "drizzle-orm";

import { DEFAULT_DATABASE_LIMITS, type DatabaseLimits } from "../config/database-limits.js";
import { connect } from "../config/database.js";
import type { packVersions } from "../schema.js";
import { inTransaction } from "../unit-of-work/pg-transaction.js";

/** A pack a database has run, with the entries it retires. */
export type StoredPack = BootedPack & Pick<typeof packVersions.$inferSelect, "retiredAt">;

/** A row as JSON. The later columns are missing in a database that hasn't got their migration. */
type JsonRow = {
    hash: string;
    pack_id: string;
    version: string;
    file_hashes: Record<string, string>;
    id_manifest: Record<string, Array<string>>;
    first_booted_at: string;
    active: boolean;
    retired_at?: Record<string, string> | null;
    shape?: PackShape | null;
};

/**
 * Every pack the database at `url` has run; none for a database no server has booted on. Reads
 * only, on one connection that it closes: a user who may do no more than select from
 * `pack_versions` is enough. It doesn't take the boot's turn, and the one lock it holds, for two
 * short queries, is that of any select, which only a migration of that table would wait for.
 *
 * The database may be older than this engine, so it takes whatever columns the table has.
 *
 * Throws `SERVER_BUSY` when the database can't be reached or doesn't answer within `limits`, and
 * Postgres' error when it refuses, also when the table is there but `url`'s user can't see it.
 */
export async function readPackHistory(
    url: string,
    limits: DatabaseLimits = DEFAULT_DATABASE_LIMITS
): Promise<Array<StoredPack>> {
    const { db, close } = connect(url, { poolSize: 1, connectionMs: limits.connectionMs });
    try {
        return await inTransaction(db.$client, limits, async (executor) => {
            await executor.execute(sql`set transaction read only`);

            // From the catalog, which everybody may read: a table this user can't see must fail
            // below, not pass for a new database.
            const {
                rows: [{ found }],
            } = await executor.execute<{ found: boolean }>(
                sql`select exists (
                    select from pg_catalog.pg_class where relname = 'pack_versions'
                ) as found`
            );
            if (!found) {
                return [];
            }

            const { rows } = await executor.execute<{ row: JsonRow }>(
                sql`select to_jsonb(pack_versions) as row from pack_versions`
            );
            return rows.map(({ row }) => storedPackOf(row));
        });
    } finally {
        await close();
    }
}

function storedPackOf(row: JsonRow): StoredPack {
    return {
        hash: row.hash,
        packId: row.pack_id,
        version: row.version,
        fileHashes: row.file_hashes,
        idManifest: row.id_manifest,
        firstBootedAt: new Date(row.first_booted_at),
        active: row.active,
        retiredAt: row.retired_at ?? null,
        shape: row.shape ?? null,
    };
}
