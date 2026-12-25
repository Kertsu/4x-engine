import type {
    PowerLeaderboardRepository,
    PowerRankingPage,
    PowerRankingQuery,
    RankedBase,
} from "@4x-engine/core";
import { sql, type SQL } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { bases } from "../schema.js";
import { allianceTagColumn, profileColumns } from "./profile-columns.js";
import { isAfterPlace, placeSql, type PlaceSql } from "./ranking-queries.js";

/** The place of a row of `bases`, which the query calls `name`. */
const basePlace = (name: SQL): PlaceSql => ({
    points: sql`${name}.power`,
    reachedAt: sql`${name}.power_as_of`,
    id: sql`${name}.id::text`,
});

/**
 * How many bases of the world come before a place or hold it: the rank of whoever holds it. Those
 * with more power are counted from the index alone; only equals need their rows read.
 */
const basesUpTo = (worldId: string, place: PlaceSql) => sql`(
    (
        select count(*) from ${bases} as other
        where other.home_world_id = ${worldId} and other.power > ${place.points}
    ) + (
        select count(*) from ${bases} as other
        where other.home_world_id = ${worldId} and other.power = ${place.points}
            and not ${isAfterPlace(basePlace(sql`other`), place)}
    )
)`;

export class PgPowerLeaderboardRepository implements PowerLeaderboardRepository {
    constructor(private readonly db: Executor) {}

    async bases({
        worldId,
        after,
        limit,
        ownId,
    }: PowerRankingQuery): Promise<PowerRankingPage<RankedBase>> {
        const afterPlace = after && placeSql(after);
        // `power <=` says nothing new, but lets the index start at the place.
        const isAfter = afterPlace
            ? sql`base.power <= ${afterPlace.points}
                and ${isAfterPlace(basePlace(sql`base`), afterPlace)}`
            : sql`true`;
        const order = sql`base.power desc, base.power_as_of asc nulls last, base.id`;

        // One query, so the ranks, the own entry and what is shown are all as of one moment. It
        // never ranks the whole world: it walks the index to the end of the page, and counts what
        // is before the page and before the own entry.
        const places = sql`(
            (
                select false as own, base.id,
                    ${afterPlace ? basesUpTo(worldId, afterPlace) : sql`0`}
                        + row_number() over (order by ${order}) as rank
                from ${bases} as base
                where base.home_world_id = ${worldId} and ${isAfter}
                order by ${order} limit ${limit}
            )
            union all
            select true, me.id, ${basesUpTo(worldId, basePlace(sql`me`))}
            from ${bases} as me where me.id = ${ownId}
        ) as place`;
        const rows = await this.db
            .select({
                own: sql<boolean>`place.own`,
                rank: sql<number>`place.rank::integer`,
                id: bases.id,
                profile: profileColumns,
                vipPoints: bases.vipPoints,
                power: bases.power,
                powerAsOf: bases.powerAsOf,
                allianceTag: allianceTagColumn,
            })
            .from(bases)
            .innerJoin(places, sql`place.id = ${bases.id}`)
            .orderBy(sql`place.own, place.rank`);

        const entries = rows.map(({ own, rank, powerAsOf, allianceTag, ...base }) => ({
            own,
            entry: {
                rank,
                id: base.id,
                points: String(base.power),
                reachedAt: powerAsOf,
                base,
                allianceTag,
            },
        }));

        return {
            entries: entries.filter(({ own }) => !own).map(({ entry }) => entry),
            own: entries.find(({ own }) => own)?.entry ?? null,
        };
    }
}
