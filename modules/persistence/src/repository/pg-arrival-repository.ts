import type {
    ArrivalRepository,
    DueQuery,
    Involvement,
    LockWait,
    MapPoint,
    ScheduledArrival,
} from "@4x-engine/core";
import { and, asc, eq, inArray, lte, notInArray, sql, type SQL } from "drizzle-orm";

import { ARRIVAL_POINT_LOCK_CLASS } from "../config/advisory-locks.js";
import type { Executor } from "../config/database.js";
import { arrivalBases, arrivals } from "../schema.js";
import { withLockWait } from "../unit-of-work/pg-transaction.js";

/** An arrival's place in the order (see compareScheduledArrivals), as columns or as values. */
type Place = { dueAt: Date | SQL; rank: number | SQL; id: string | SQL };

/** Arrivals in the order they are processed in, which `arrivals_due_idx` keeps. */
const FIRST_TO_LAST = [asc(arrivals.dueAt), asc(arrivals.rank), asc(arrivals.id)];

/** An arrival's row, with the bases it lists. */
const ARRIVAL_COLUMNS = {
    id: arrivals.id,
    kind: arrivals.kind,
    rank: arrivals.rank,
    dueAt: arrivals.dueAt,
    worldId: arrivals.worldId,
    pointId: arrivals.pointId,
    detailId: arrivals.detailId,
    baseIds: sql<Array<string>>`array(
        select ${arrivalBases.baseId} from ${arrivalBases}
        where ${arrivalBases.arrivalId} = ${arrivals.id} order by ${arrivalBases.baseId}
    )`,
};

type ArrivalRow = Omit<ScheduledArrival, "point"> & {
    worldId: string | null;
    pointId: string | null;
};

function toArrival({ worldId, pointId, ...row }: ArrivalRow): ScheduledArrival {
    return { ...row, point: worldId !== null && pointId !== null ? { worldId, pointId } : null };
}

/** `place` as a row value to compare `(due_at, rank, id)` with. */
function rowOf({ dueAt, rank, id }: Place): SQL {
    return sql`(${dueAt}::timestamptz, ${rank}::smallint, ${id}::uuid)`;
}

/**
 * The first arrival of a base, or of a point, as a row value: one step into an index. A
 * subquery with a limit, which Postgres runs as it is for each row asked about, instead of turning
 * it into a join of the whole list with itself.
 */
function firstOfBase(baseId: SQL): SQL {
    return sql`(
        select (first.due_at, first.rank, first.arrival_id) from arrival_bases first
        where first.base_id = ${baseId}
        order by first.due_at, first.rank, first.arrival_id limit 1
    )`;
}

function firstAtPoint(worldId: SQL, pointId: SQL): SQL {
    return sql`(
        select (first.due_at, first.rank, first.id) from arrivals first
        where first.world_id = ${worldId} and first.point_id = ${pointId}
        order by first.due_at, first.rank, first.id limit 1
    )`;
}

/** Whether an arrival before `place` lists one of `baseIds` (a `uuid[]`). */
function earlierOfBases(baseIds: SQL, place: Place): SQL {
    return sql`exists (
        select 1 from unnest(${baseIds}) as involved(base_id)
        where ${firstOfBase(sql`involved.base_id`)} < ${rowOf(place)}
    )`;
}

/** Whether an arrival before `place` is at one of `points`. */
function earlierAtPoints(points: ReadonlyArray<MapPoint>, place: Place): SQL {
    return sql`exists (
        select 1 from unnest(${uuids(points.map(({ worldId }) => worldId))},
            ${sql.param(points.map(({ pointId }) => pointId))}::text[]) as involved(world_id, point_id)
        where ${firstAtPoint(sql`involved.world_id`, sql`involved.point_id`)} < ${rowOf(place)}
    )`;
}

/** `ids` as a parameter of type `uuid[]`. */
function uuids(ids: ReadonlyArray<string>): SQL {
    return sql`${sql.param(ids)}::uuid[]`;
}

export class PgArrivalRepository implements ArrivalRepository {
    constructor(private readonly db: Executor) {}

    async add({ point, baseIds, ...arrival }: ScheduledArrival): Promise<void> {
        if (baseIds.length === 0 && !point) {
            throw new Error(`arrival ${arrival.id} involves no base and no map point`);
        }

        if (point) {
            await this.lockPoints([point]);
        }
        await this.db.insert(arrivals).values({
            ...arrival,
            worldId: point?.worldId ?? null,
            pointId: point?.pointId ?? null,
        });
        if (baseIds.length > 0) {
            const { id: arrivalId, dueAt, rank } = arrival;
            await this.db
                .insert(arrivalBases)
                .values(
                    [...new Set(baseIds)].map((baseId) => ({ arrivalId, baseId, dueAt, rank }))
                );
        }
    }

    async findById(id: string): Promise<ScheduledArrival | null> {
        const [row] = await this.db
            .select(ARRIVAL_COLUMNS)
            .from(arrivals)
            .where(eq(arrivals.id, id));
        return row ? toArrival(row) : null;
    }

    async lockById(id: string): Promise<ScheduledArrival | null> {
        const [row] = await this.db
            .select(ARRIVAL_COLUMNS)
            .from(arrivals)
            .where(eq(arrivals.id, id))
            .for("update", { of: arrivals });
        return row ? toArrival(row) : null;
    }

    async lockPoints(points: ReadonlyArray<MapPoint>, wait?: LockWait): Promise<void> {
        if (points.length === 0) {
            return;
        }

        // One point at a time in the order of their keys, so two lockers never wait in a circle.
        const { rows } = await this.db.execute<{ key: number }>(sql`
            select distinct hashtext(world_id || '/' || point_id) as "key"
            from unnest(${sql.param(points.map(({ worldId }) => worldId))}::text[],
                ${sql.param(points.map(({ pointId }) => pointId))}::text[])
                as point(world_id, point_id)
            order by 1
        `);
        await withLockWait(this.db, wait, async () => {
            for (const { key } of rows) {
                await this.db.execute(
                    sql`select pg_advisory_xact_lock(${ARRIVAL_POINT_LOCK_CLASS}, ${key})`
                );
            }
        });
    }

    async remove(id: string): Promise<boolean> {
        const removed = await this.db
            .delete(arrivals)
            .where(eq(arrivals.id, id))
            .returning({ id: arrivals.id });
        return removed.length > 0;
    }

    async hasEarlier(
        arrival: ScheduledArrival,
        { baseIds, points }: Involvement
    ): Promise<boolean> {
        const {
            rows: [{ earlier }],
        } = await this.db.execute<{ earlier: boolean }>(sql`
            select ${earlierOfBases(uuids([...new Set([...arrival.baseIds, ...baseIds])]), arrival)}
                or ${earlierAtPoints([...points, ...(arrival.point ? [arrival.point] : [])], arrival)}
                as "earlier"
        `);
        return earlier;
    }

    async due({ now, kinds, skipIds, limit }: DueQuery): Promise<Array<ScheduledArrival>> {
        if (kinds.length === 0) {
            return [];
        }

        const place = {
            dueAt: sql`${arrivals.dueAt}`,
            rank: sql`${arrivals.rank}`,
            id: sql`${arrivals.id}`,
        };
        const rows = await this.db
            .select(ARRIVAL_COLUMNS)
            .from(arrivals)
            .where(
                and(
                    lte(arrivals.dueAt, now),
                    inArray(arrivals.kind, [...kinds]),
                    // One parameter, which Postgres looks ids up in by hash, however many.
                    skipIds.length > 0
                        ? sql`not (${arrivals.id} = any(${uuids(skipIds)}))`
                        : undefined,
                    // Nothing earlier lists one of its bases: an aggregate, which isn't turned into
                    // a join either.
                    sql`not coalesce((
                        select bool_or(${firstOfBase(sql`listed.base_id`)} < ${rowOf(place)})
                        from arrival_bases listed where listed.arrival_id = ${arrivals.id}
                    ), false)`,
                    sql`(${arrivals.worldId} is null or not (
                        ${firstAtPoint(sql`${arrivals.worldId}`, sql`${arrivals.pointId}`)} < ${rowOf(place)}
                    ))`
                )
            )
            .orderBy(...FIRST_TO_LAST)
            .limit(limit);

        return rows.map(toArrival);
    }

    async dueOfOtherKinds(
        now: Date,
        kinds: ReadonlyArray<string>
    ): Promise<Array<{ kind: string; count: number }>> {
        return this.db
            .select({ kind: arrivals.kind, count: sql<number>`count(*)::int` })
            .from(arrivals)
            .where(
                and(
                    lte(arrivals.dueAt, now),
                    kinds.length > 0 ? notInArray(arrivals.kind, [...kinds]) : undefined
                )
            )
            .groupBy(arrivals.kind)
            .orderBy(asc(arrivals.kind));
    }

    async overdueInvolving(
        { baseIds, points }: Involvement,
        now: Date,
        limit: number
    ): Promise<Array<ScheduledArrival>> {
        // The first `limit` of each base and of each point, each read in order from its index.
        const { rows } = await this.db.execute<{ id: string }>(sql`
            select id from (
                select listed.arrival_id as id, listed.due_at, listed.rank
                from unnest(${uuids(baseIds)}) as involved(base_id)
                cross join lateral (
                    select arrival_id, due_at, rank from arrival_bases
                    where base_id = involved.base_id and due_at <= ${now}::timestamptz
                    order by due_at, rank, arrival_id limit ${limit}
                ) as listed
                union
                select at_point.id, at_point.due_at, at_point.rank
                from unnest(${uuids(points.map(({ worldId }) => worldId))},
                    ${sql.param(points.map(({ pointId }) => pointId))}::text[])
                    as involved(world_id, point_id)
                cross join lateral (
                    select id, due_at, rank from arrivals
                    where world_id = involved.world_id and point_id = involved.point_id
                        and due_at <= ${now}::timestamptz
                    order by due_at, rank, id limit ${limit}
                ) as at_point
            ) as found
            order by due_at, rank, id limit ${limit}
        `);
        if (rows.length === 0) {
            return [];
        }

        const found = await this.db
            .select(ARRIVAL_COLUMNS)
            .from(arrivals)
            .where(
                inArray(
                    arrivals.id,
                    rows.map(({ id }) => id)
                )
            )
            .orderBy(...FIRST_TO_LAST);
        return found.map(toArrival);
    }
}
