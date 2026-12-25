import type {
    PowerLeaderboardRepository,
    PowerRankingPage,
    PowerRankingQuery,
    RankedAlliance,
    RankedBase,
} from "@4x-engine/core";
import { eq, sql, type SQL } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { allianceMemberships, alliances, bases } from "../schema.js";
import {
    allianceFoundedAt,
    alliancePower,
    isCurrentMembership,
    isMemberFrom,
} from "./alliance-members.js";
import { allianceTagColumn, profileColumns } from "./profile-columns.js";
import { isAfterPlace, placeSql, ranked, rankingPage, type PlaceSql } from "./ranking-queries.js";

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

        return toPage(
            rows.map(({ own, rank, powerAsOf, allianceTag, ...base }) => ({
                own,
                entry: {
                    rank,
                    id: base.id,
                    points: String(base.power),
                    reachedAt: powerAsOf,
                    base,
                    allianceTag,
                },
            }))
        );
    }

    async alliances({
        worldId,
        after,
        limit,
        ownId,
    }: PowerRankingQuery): Promise<PowerRankingPage<RankedAlliance>> {
        const standings = this.db
            .select({
                worldId: sql`${alliances.worldId}`.as("world_id"),
                id: sql`${alliances.id}::text`.as("id"),
                points: alliancePower.as("points"),
                reachedAt: allianceFoundedAt.as("reached_at"),
            })
            .from(alliances)
            .leftJoin(allianceMemberships, isCurrentMembership)
            .leftJoin(bases, isMemberFrom(worldId))
            .where(eq(alliances.worldId, worldId))
            .groupBy(alliances.id);
        const ranking = ranked(standings, { perWorld: false });

        const rows = await this.db
            .select({
                own: sql<boolean>`place.own`,
                rank: sql<number>`place.rank`,
                id: alliances.id,
                points: sql<string>`place.points::text`,
                reachedAt: alliances.createdAt,
                name: alliances.name,
                tag: alliances.tag,
                memberCount: alliances.memberCount,
            })
            .from(alliances)
            .innerJoin(
                sql`(${rankingPage(ranking, { after, limit, ownId, stored: false })}) as place`,
                sql`place.id::uuid = ${alliances.id}`
            )
            .orderBy(sql`place.own, place.rank`);

        return toPage(rows.map(({ own, ...entry }) => ({ own, entry })));
    }
}

/** The page's entries and the own one, from rows in order that say which they are. */
function toPage<Entry>(rows: Array<{ own: boolean; entry: Entry }>): PowerRankingPage<Entry> {
    return {
        entries: rows.filter(({ own }) => !own).map(({ entry }) => entry),
        own: rows.find(({ own }) => own)?.entry ?? null,
    };
}
