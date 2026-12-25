import type { OwnedCommander } from "@4x-engine/core";
import { sql } from "drizzle-orm";

import * as schema from "../schema.js";

type StoredCommander = [commanderId: string, unlockedAt: string];

/**
 * The commanders of a base, as a column of a query that reads or writes its row in `bases`: every
 * load and save needs them, and so they cost no query of their own. Null when it owns none.
 */
export function commandersColumn() {
    const { bases, baseCommanders } = schema;
    // `${bases}.id` instead of the column: in a query of one table, Drizzle leaves out its table.
    return sql<Array<StoredCommander> | null>`(
        select json_agg(
            json_build_array(owned.commander_id, owned.unlocked_at)
            order by owned.unlocked_at, owned.commander_id
        )
        from ${baseCommanders} as owned
        where owned.base_id = ${bases}.id
    )`;
}

export function fromCommandersColumn(
    commanders: ReadonlyArray<StoredCommander> | null
): Array<OwnedCommander> {
    return (commanders ?? []).map(([commanderId, unlockedAt]) => ({
        commanderId,
        unlockedAt: new Date(unlockedAt),
    }));
}
