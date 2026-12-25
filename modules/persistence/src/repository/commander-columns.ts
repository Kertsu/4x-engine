import type { OwnedCommander } from "@4x-engine/core";
import { sql, type SQL } from "drizzle-orm";

import * as schema from "../schema.js";

type StoredCommander = [commanderId: string, unlockedAt: string, xp: number, stars: number];

/** Not the column: in a query of one table, Drizzle leaves out its table. */
const OWN_ROW = sql`${schema.bases}.id`;

/**
 * The commanders of a base, as a column of a query that reads or writes its row in `bases`: every
 * load and save needs them, and so they cost no query of their own. Null when it owns none.
 *
 * A query that joins other rows to the base's gives the base's id as `baseId`: Postgres then reads
 * the commanders once, not again for each joined row.
 */
export function commandersColumn(baseId: string | SQL = OWN_ROW) {
    const { baseCommanders } = schema;
    return sql<Array<StoredCommander> | null>`(
        select json_agg(
            json_build_array(owned.commander_id, owned.unlocked_at, owned.xp, owned.stars)
            order by owned.unlocked_at, owned.commander_id
        )
        from ${baseCommanders} as owned
        where owned.base_id = ${baseId}
    )`;
}

export function fromCommandersColumn(
    commanders: ReadonlyArray<StoredCommander> | null
): Array<OwnedCommander> {
    return (commanders ?? []).map(([commanderId, unlockedAt, xp, stars]) => ({
        commanderId,
        unlockedAt: new Date(unlockedAt),
        xp,
        stars,
    }));
}
