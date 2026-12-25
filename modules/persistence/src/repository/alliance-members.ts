import { and, eq, isNull, sql } from "drizzle-orm";

import { allianceMemberships, alliances, bases } from "../schema.js";

/**
 * For queries that sum up each alliance's power: they join its members' bases by these two
 * conditions and group by the alliance. A subquery for each alliance would look up every base by
 * itself.
 */
export const isCurrentMembership = and(
    eq(allianceMemberships.allianceId, alliances.id),
    isNull(allianceMemberships.leftAt)
);

/**
 * All members of an alliance are from its world. Naming it lets Postgres read their power from the
 * index of that world's bases, not from every base's row.
 */
export const isMemberFrom = (worldId: string) =>
    and(eq(bases.id, allianceMemberships.baseId), eq(bases.homeWorldId, worldId));

/** The exact sum of the members' power, as a decimal. */
export const alliancePower = sql<string>`coalesce(sum(${bases.power}), 0)`;

/** When an alliance was founded, for an order: a cursor holds milliseconds, so it goes no finer. */
export const allianceFoundedAt = sql`date_trunc('milliseconds', ${alliances.createdAt})`;
