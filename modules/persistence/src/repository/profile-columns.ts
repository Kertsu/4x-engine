import { sql } from "drizzle-orm";

import { allianceMemberships, alliances, bases } from "../schema.js";

/** The columns of `bases` that make a BaseProfile. */
export const profileColumns = {
    name: bases.name,
    avatar: bases.avatar,
    frame: bases.frame,
    motto: bases.motto,
    unlocks: bases.unlocks,
    renamedAt: bases.renamedAt,
};

/**
 * The tag of a base's alliance now, to select from `bases`. Asked of each base on its own, so only
 * the memberships of the bases listed are read, one probe of the current membership's index each,
 * however many others there are. Drizzle leaves a select's columns unqualified, so the subquery
 * names its own.
 */
export const allianceTagColumn = sql<string | null>`(
    select alliance.tag from ${allianceMemberships} as membership
    join ${alliances} as alliance on alliance.id = membership.alliance_id
    where membership.base_id = ${bases}.id and membership.left_at is null
)`;
