import type { RankingPlace } from "@4x-engine/core";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** The parts of a place in a ranking, as columns or as values. */
export type PlaceSql = Record<keyof RankingPlace, SQLWrapper>;

/** A cursor's place, for `isAfterPlace`. */
export const placeSql = ({ points, reachedAt, id }: RankingPlace<number | string>): PlaceSql => ({
    points: sql`${points}::numeric`,
    reachedAt: sql`${reachedAt?.toISOString() ?? null}::timestamptz`,
    id: sql`${id}::text`,
});

/** Whether `row` comes after `place` in the order of core's RankingPlace; ids are text. */
export const isAfterPlace = (row: PlaceSql, place: PlaceSql): SQL => sql`(
    ${row.points} < ${place.points} or ${row.points} = ${place.points} and (
        coalesce(${row.reachedAt}, 'infinity'), ${row.id} collate "C"
    ) > (coalesce(${place.reachedAt}, 'infinity'), ${place.id})
)`;

/**
 * The standings, rows of `world_id`, `id`, `points` and `reached_at`, with their ranks in the order
 * of core's RankingPlace, all together or each world's by themselves.
 */
export const ranked = (standings: SQLWrapper, { perWorld }: { perWorld: boolean }): SQL => sql`
    select world_id, row_number() over (
        ${perWorld ? sql`partition by world_id` : sql``}
        order by points desc, reached_at asc nulls last, id collate "C"
    )::integer as rank, id, points, reached_at
    from (${standings}) as standings`;

type PageOptions = {
    /** Starts after this place. */
    after?: RankingPlace<number | string>;
    /** Left out: to the end. */
    limit?: number;
    /** Whose own entry to add, wherever it ranks. */
    ownId: string | null;
    /** Whether the ranking is stored and read by index, not worked out by the query. */
    stored: boolean;
};

/**
 * A page of a ranking, rows of `rank`, `id`, `points` and `reached_at`: its entries with `own`
 * false, and that of `ownId` once more with `own` true. One query, so both are from the same
 * ranking.
 */
export const rankingPage = (ranking: SQL, { after, limit, ownId, stored }: PageOptions): SQL => sql`
    with ranking as ${stored ? sql`not materialized` : sql`materialized`} (${ranking})
    select false as own, page.rank, page.id, page.points, page.reached_at
    from (
        select * from ranking
        where ${after ? isAfterPlace(RANKING_ROW, placeSql(after)) : sql`true`}
        order by rank limit ${limit ?? null}
    ) as page
    union all
    select true, rank, id, points, reached_at from ranking where id = ${ownId}`;

const RANKING_ROW: PlaceSql = {
    points: sql`points`,
    reachedAt: sql`reached_at`,
    id: sql`id`,
};
