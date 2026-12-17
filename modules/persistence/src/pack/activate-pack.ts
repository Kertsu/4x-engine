import { requireBootable, type BootOptions, type PackVersion } from "@4x-engine/core";
import { eq, sql } from "drizzle-orm";

import { PACK_LOCK } from "../config/advisory-locks.js";
import { takeBootTurn } from "../config/boot-turn.js";
import type { Db } from "../config/database.js";
import { packVersions } from "../schema.js";

/**
 * The database's clock, because servers' clocks differ, and always after every other pack, even if
 * that clock went back. The order decides what a downgrade is.
 */
const AFTER_EVERY_OTHER = sql`greatest(
    clock_timestamp(),
    (select max(${packVersions.firstBootedAt}) from ${packVersions}) + interval '1 millisecond'
)`;

/**
 * Makes `pack` the active one of the database, and records it when it is new there. Servers
 * starting together take turns, each in one transaction, so every one is checked against what the
 * one before it left. A refused pack changes nothing.
 *
 * Throws `PACK_ID_MISMATCH`, `PACK_VERSION_REUSED` or `PACK_DOWNGRADE` when the pack may not run on
 * this database (see `requireBootable`).
 */
export async function activatePack(
    db: Db,
    pack: PackVersion,
    options: BootOptions = {}
): Promise<void> {
    await takeBootTurn(db.$client, PACK_LOCK, (connection) =>
        connection.transaction(async (transaction) => {
            const history = await transaction.select().from(packVersions);

            requireBootable(pack, history, options);

            const known = history.find(({ hash }) => hash === pack.hash);
            if (known?.active) {
                return;
            }

            // The old one first: the database refuses two active packs, even for a moment.
            await transaction
                .update(packVersions)
                .set({ active: false })
                .where(eq(packVersions.active, true));
            if (known) {
                await transaction
                    .update(packVersions)
                    .set({ active: true })
                    .where(eq(packVersions.hash, pack.hash));
            } else {
                await transaction
                    .insert(packVersions)
                    .values({ ...pack, firstBootedAt: AFTER_EVERY_OTHER, active: true });
            }
        })
    );
}
