import {
    compareScheduledArrivals,
    type ArrivalEnding,
    type ArrivalFailureNote,
    type ArrivalPageQuery,
    type ArrivalPlace,
    type ArrivalRecord,
    type ArrivalRepository,
    type DueQuery,
    type FailureGroup,
    type Involvement,
    type ListedArrival,
    type LockWait,
    type MapPoint,
    type ScheduledArrival,
    type SeenFailures,
    type WakeClaim,
    FAILURE_GROUPS,
    LONGEST_RETRY_MS,
} from "@4x-engine/core";
import {
    and,
    asc,
    eq,
    inArray,
    isNull,
    lt,
    lte,
    ne,
    notInArray,
    or,
    sql,
    type SQL,
    type SQLWrapper,
} from "drizzle-orm";

import { ARRIVAL_POINT_LOCK_CLASS } from "../config/advisory-locks.js";
import type { Executor } from "../config/database.js";
import { arrivalBases, arrivalPauses, arrivals, endedArrivals } from "../schema.js";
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
    retryAt: arrivals.retryAt,
    tries: arrivals.tries,
    failures: arrivals.failures,
    group: arrivals.failureGroup,
    lastError: arrivals.lastError,
    firstFailedAt: arrivals.firstFailedAt,
    failedAt: arrivals.failedAt,
};

type ArrivalRow = Omit<ScheduledArrival, "point"> & {
    worldId: string | null;
    pointId: string | null;
    retryAt: Date | null;
    tries: number;
    failures: number;
    group: FailureGroup | null;
    lastError: string | null;
    firstFailedAt: Date | null;
    failedAt: Date | null;
};

function toArrival({
    worldId,
    pointId,
    retryAt,
    tries,
    failures,
    group,
    lastError,
    firstFailedAt,
    failedAt,
    ...row
}: ArrivalRow): ListedArrival {
    return {
        ...row,
        point: worldId !== null && pointId !== null ? { worldId, pointId } : null,
        retryAt,
        failure:
            group !== null && lastError !== null && firstFailedAt !== null && failedAt !== null
                ? { tries, failures, group, lastError, firstFailedAt, failedAt }
                : null,
    };
}

/** What is failing, which `arrivals_retry_idx` holds. */
const FAILING = sql`${arrivals.failedAt} is not null`;

/** Rests, or rested before its kind was woken (see isResting); never null. */
const RESTING = sql`${arrivals.retryAt} > ${arrivals.failedAt} + ${LONGEST_RETRY_MS} * interval '1 millisecond'`;

/** The largest `integer`: no count of tries or failures grows past it. */
const MAX_COUNT = 2_147_483_647;

/** `count` plus one if `add`, but never past MAX_COUNT. */
function countedUp(count: SQLWrapper, add: boolean): SQL {
    return add ? sql`least(${count}, ${MAX_COUNT - 1}) + 1` : sql`${count}`;
}

/** How an ended arrival was ended, as its row says. */
function toEnding(how: string): ArrivalEnding {
    if (how !== "failed" && how !== "cancelled") {
        throw new Error(`an arrival can't have been ended as "${how}"`);
    }
    return how;
}

/** The longest error kept for operators; the log has all of it. */
const MAX_ERROR_LENGTH = 2_000;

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

/** The key of a map point's lock, within ARRIVAL_POINT_LOCK_CLASS. */
function pointLockKey(worldId: SQL, pointId: SQL): SQL {
    return sql`hashtext(${worldId} || '/' || ${pointId})`;
}

/** `ids` as a parameter of type `uuid[]`. */
function uuids(ids: ReadonlyArray<string>): SQL {
    return sql`${sql.param(ids)}::uuid[]`;
}

/** Not one of `ids`: one parameter, which Postgres looks ids up in by hash, however many. */
function notOneOf(ids: ReadonlyArray<string>): SQL | undefined {
    return ids.length > 0 ? sql`not (${arrivals.id} = any(${uuids(ids)}))` : undefined;
}

/** Whether nothing earlier than the row of `arrivals` lists one of its bases or is at its point. */
const NOTHING_EARLIER = (() => {
    const place = {
        dueAt: sql`${arrivals.dueAt}`,
        rank: sql`${arrivals.rank}`,
        id: sql`${arrivals.id}`,
    };
    // An aggregate, which isn't turned into a join either (see firstOfBase).
    return sql`not coalesce((
            select bool_or(${firstOfBase(sql`listed.base_id`)} < ${rowOf(place)})
            from arrival_bases listed where listed.arrival_id = ${arrivals.id}
        ), false)
        and (${arrivals.worldId} is null or not (
            ${firstAtPoint(sql`${arrivals.worldId}`, sql`${arrivals.pointId}`)} < ${rowOf(place)}
        ))`;
})();

export class PgArrivalRepository implements ArrivalRepository {
    constructor(private readonly db: Executor) {}

    async add({ point, baseIds, ...arrival }: ScheduledArrival): Promise<void> {
        if (baseIds.length === 0 && !point) {
            throw new Error(`arrival ${arrival.id} involves no base and no map point`);
        }

        if (point) {
            await this.sharePoint(point);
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

    async findById(id: string): Promise<ListedArrival | null> {
        const [row] = await this.db
            .select(ARRIVAL_COLUMNS)
            .from(arrivals)
            .where(eq(arrivals.id, id));
        return row ? toArrival(row) : null;
    }

    async lockById(id: string): Promise<ListedArrival | null> {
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
            select distinct ${pointLockKey(sql`world_id`, sql`point_id`)} as "key"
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

    async sharePoint({ worldId, pointId }: MapPoint): Promise<void> {
        const key = pointLockKey(sql`${worldId}::text`, sql`${pointId}::text`);
        await this.db.execute(
            sql`select pg_advisory_xact_lock_shared(${ARRIVAL_POINT_LOCK_CLASS}, ${key})`
        );
    }

    async remove(id: string): Promise<boolean> {
        const removed = await this.db
            .delete(arrivals)
            .where(eq(arrivals.id, id))
            .returning({ id: arrivals.id });
        return removed.length > 0;
    }

    async addBase(id: string, baseId: string): Promise<boolean> {
        const { rows } = await this.db.execute(sql`
            insert into ${arrivalBases} (arrival_id, base_id, due_at, rank)
            select id, ${baseId}::uuid, due_at, rank from ${arrivals} where id = ${id}::uuid
            returning arrival_id
        `);
        return rows.length > 0;
    }

    async removeBase(id: string, baseId: string): Promise<void> {
        await this.db
            .delete(arrivalBases)
            .where(and(eq(arrivalBases.arrivalId, id), eq(arrivalBases.baseId, baseId)));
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

    async due({ now, kinds, skipIds, limit }: DueQuery): Promise<Array<ListedArrival>> {
        if (kinds.length === 0) {
            return [];
        }

        const rows = await this.db
            .select(ARRIVAL_COLUMNS)
            .from(arrivals)
            .where(
                and(
                    lte(arrivals.dueAt, now),
                    inArray(arrivals.kind, [...kinds]),
                    // In order from arrivals_fresh_idx.
                    isNull(arrivals.failedAt),
                    notOneOf(skipIds),
                    NOTHING_EARLIER
                )
            )
            .orderBy(...FIRST_TO_LAST)
            .limit(limit);

        return rows.map(toArrival);
    }

    async dueRetries({ now, kinds, skipIds, limit }: DueQuery): Promise<Array<ListedArrival>> {
        if (kinds.length === 0) {
            return [];
        }

        // The first `limit` of each queue, in order from its part of arrivals_retry_idx.
        const inQueue = this.db
            .select({ id: arrivals.id })
            .from(arrivals)
            .where(
                and(
                    FAILING,
                    sql`${arrivals.kind} = queue.kind`,
                    sql`${arrivals.failureGroup} = queue.failure_group`,
                    lte(arrivals.retryAt, now),
                    lte(arrivals.dueAt, now),
                    notOneOf(skipIds),
                    NOTHING_EARLIER
                )
            )
            .orderBy(asc(arrivals.retryAt), asc(arrivals.id))
            .limit(limit);
        const rows = await this.db
            .select(ARRIVAL_COLUMNS)
            .from(arrivals)
            .where(
                sql`${arrivals.id} in (
                    select first.id
                    from (
                        select kind, failure_group
                        from unnest(${sql.param(kinds)}::text[]) as kinds(kind),
                            unnest(${sql.param(FAILURE_GROUPS)}::text[]) as groups(failure_group)
                    ) as queue
                    cross join lateral (${inQueue}) as first
                )`
            )
            .orderBy(asc(arrivals.retryAt), asc(arrivals.id));

        return rows.map(toArrival);
    }

    async earliestDue(): Promise<Date | null> {
        const [first] = await this.db
            .select({ dueAt: arrivals.dueAt })
            .from(arrivals)
            .orderBy(...FIRST_TO_LAST)
            .limit(1);
        return first?.dueAt ?? null;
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
        before: ArrivalPlace | null,
        limit: number
    ): Promise<Array<ListedArrival>> {
        if (baseIds.length === 0 && points.length === 0) {
            return [];
        }

        const listedBefore = before
            ? sql`and (due_at, rank, arrival_id) < ${rowOf(before)}`
            : sql``;
        const atPointBefore = before ? sql`and (due_at, rank, id) < ${rowOf(before)}` : sql``;
        // The first `limit` of each base and of each point, each read in order from its index,
        // then the rows of the first `limit` of them all: one round trip.
        const found = sql`(
            select id from (
                select listed.arrival_id as id, listed.due_at, listed.rank
                from unnest(${uuids(baseIds)}) as involved(base_id)
                cross join lateral (
                    select arrival_id, due_at, rank from arrival_bases
                    where base_id = involved.base_id ${listedBefore}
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
                        ${atPointBefore}
                    order by due_at, rank, id limit ${limit}
                ) as at_point
            ) as found
            order by due_at, rank, id limit ${limit}
        )`;
        const rows = await this.db
            .select(ARRIVAL_COLUMNS)
            .from(arrivals)
            .where(sql`${arrivals.id} in ${found}`)
            .orderBy(...FIRST_TO_LAST);

        return rows.map(toArrival);
    }

    async recordFailure(
        id: string,
        seen: SeenFailures,
        { group, lastError, failedAt, retryAt, counted, timedOut }: ArrivalFailureNote
    ): Promise<boolean> {
        const noted = await this.db
            .update(arrivals)
            .set({
                tries: countedUp(arrivals.tries, counted),
                failures: countedUp(arrivals.failures, !timedOut),
                failureGroup: group,
                lastError: lastError.slice(0, MAX_ERROR_LENGTH),
                firstFailedAt: sql`coalesce(${arrivals.firstFailedAt}, ${failedAt}::timestamptz)`,
                failedAt,
                retryAt,
            })
            .where(
                and(
                    // Passed over while another transaction holds the row: its try notes itself.
                    sql`${arrivals.id} in (
                        select id from arrivals where id = ${id} for update skip locked
                    )`,
                    eq(arrivals.tries, seen.tries),
                    seen.failedAt === null
                        ? isNull(arrivals.failedAt)
                        : eq(arrivals.failedAt, seen.failedAt)
                )
            )
            .returning({ id: arrivals.id });

        return noted.length > 0;
    }

    async countFailing(kind: string, exceptId?: string): Promise<number> {
        const [{ count }] = await this.db
            .select({ count: sql<number>`count(*)::int` })
            .from(arrivals)
            .where(
                and(
                    eq(arrivals.kind, kind),
                    FAILING,
                    exceptId === undefined ? undefined : ne(arrivals.id, exceptId)
                )
            );

        return count;
    }

    async pausedUntil(kind: string): Promise<Date | null> {
        const [row] = await this.db
            .select({ until: arrivalPauses.heldUntil })
            .from(arrivalPauses)
            .where(eq(arrivalPauses.kind, kind));

        return row?.until ?? null;
    }

    async lockPause(kind: string): Promise<Date | null> {
        const [row] = await this.db
            .select({ until: arrivalPauses.heldUntil })
            .from(arrivalPauses)
            .where(eq(arrivalPauses.kind, kind))
            .for("update");

        return row?.until ?? null;
    }

    async holdPause(kind: string, until: Date): Promise<void> {
        await this.db
            .insert(arrivalPauses)
            .values({ kind, heldUntil: until })
            .onConflictDoUpdate({
                target: arrivalPauses.kind,
                set: { heldUntil: sql`greatest(${arrivalPauses.heldUntil}, excluded.held_until)` },
            });
    }

    async wake(
        kind: string,
        now: Date,
        { wokenBefore, pauseEnded }: WakeClaim
    ): Promise<number | null> {
        const claimed = await this.db
            .update(arrivalPauses)
            .set({ wokenAt: now })
            .where(
                and(
                    eq(arrivalPauses.kind, kind),
                    or(isNull(arrivalPauses.wokenAt), lte(arrivalPauses.wokenAt, wokenBefore)),
                    pauseEnded
                        ? and(
                              lte(arrivalPauses.heldUntil, now),
                              or(
                                  isNull(arrivalPauses.wokenAt),
                                  lt(arrivalPauses.wokenAt, arrivalPauses.heldUntil)
                              )
                          )
                        : undefined
                )
            )
            .returning({ kind: arrivalPauses.kind });
        if (claimed.length === 0) {
            return null;
        }

        // From arrivals_retry_idx (only one that failed often rests), those locked now passed over.
        const often: FailureGroup = "often";
        const woken = await this.db.execute(sql`
            update arrivals set retry_at = ${now}::timestamptz
            where id in (
                select id from arrivals
                where kind = ${kind} and failure_group = ${often} and ${FAILING} and retry_at > ${now}::timestamptz and ${RESTING}
                for update skip locked
            )
        `);
        return woken.rowCount ?? 0;
    }

    async endedPauses(now: Date): Promise<Array<string>> {
        const rows = await this.db
            .select({ kind: arrivalPauses.kind })
            .from(arrivalPauses)
            .where(
                and(
                    lte(arrivalPauses.heldUntil, now),
                    or(
                        isNull(arrivalPauses.wokenAt),
                        lt(arrivalPauses.wokenAt, arrivalPauses.heldUntil)
                    )
                )
            )
            .orderBy(asc(arrivalPauses.kind));

        return rows.map(({ kind }) => kind);
    }

    async end(arrival: ListedArrival, how: ArrivalEnding, endedAt: Date): Promise<void> {
        const { id, kind, rank, dueAt, baseIds, point, detailId, failure } = arrival;
        await this.db.insert(endedArrivals).values({
            id,
            kind,
            rank,
            dueAt,
            baseIds: [...baseIds],
            worldId: point?.worldId ?? null,
            pointId: point?.pointId ?? null,
            detailId,
            tries: failure?.tries ?? 0,
            lastError: failure?.lastError ?? null,
            failedAt: failure?.failedAt ?? null,
            how,
            endedAt,
        });
        await this.remove(id);
    }

    async page({ failed, after, limit }: ArrivalPageQuery): Promise<Array<ArrivalRecord>> {
        const listed = this.db
            .select(ARRIVAL_COLUMNS)
            .from(arrivals)
            .where(
                and(
                    failed ? sql`${arrivals.failedAt} is not null` : undefined,
                    after
                        ? sql`(${arrivals.dueAt}, ${arrivals.rank}, ${arrivals.id}) > ${rowOf(after)}`
                        : undefined
                )
            )
            .orderBy(...FIRST_TO_LAST)
            .limit(limit);
        const onList: Array<ArrivalRecord> = (await listed).map((row) => {
            const { failure: _, ...arrival } = toArrival(row);
            const { tries, lastError, failedAt, retryAt } = row;
            const failingSince = row.firstFailedAt;

            return { ...arrival, tries, lastError, failedAt, failingSince, retryAt, ended: null };
        });
        if (!failed) {
            return onList;
        }

        const ended = await this.db
            .select()
            .from(endedArrivals)
            .where(
                after
                    ? sql`(${endedArrivals.dueAt}, ${endedArrivals.rank}, ${endedArrivals.id}) > ${rowOf(after)}`
                    : undefined
            )
            .orderBy(asc(endedArrivals.dueAt), asc(endedArrivals.rank), asc(endedArrivals.id))
            .limit(limit);
        const endedRecords: Array<ArrivalRecord> = ended.map(
            ({ worldId, pointId, how, endedAt, ...row }) => ({
                ...row,
                point: worldId !== null && pointId !== null ? { worldId, pointId } : null,
                failingSince: null,
                retryAt: null,
                ended: { how: toEnding(how), at: endedAt },
            })
        );

        // An arrival is on the list or ended, never both, so the two pages merge into one.
        return [...onList, ...endedRecords]
            .toSorted((left, right) => compareScheduledArrivals(left, right))
            .slice(0, limit);
    }

    async pruneEnded(before: Date): Promise<number> {
        const deleted = await this.db
            .delete(endedArrivals)
            .where(lt(endedArrivals.endedAt, before))
            .returning({ id: endedArrivals.id });

        return deleted.length;
    }
}
