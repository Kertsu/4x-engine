import type { LockWait } from "../base/base-repository.js";
import type { Involvement, MapPoint, ScheduledArrival } from "./arrival.js";

/** Which due arrivals to take; see ArrivalRepository.due. */
export type DueQuery = {
    /** By the clock of the server that asks. */
    now: Date;
    /** The kinds this server can apply. */
    kinds: ReadonlyArray<string>;
    /** Left out, such as those that already failed or were busy in this pass. */
    skipIds: ReadonlyArray<string>;
    limit: number;
};

/**
 * The scheduled list: every shared moment that is still to come or still to be processed, in the
 * order of compareScheduledArrivals.
 *
 * Locks, in the lock order of docs/conventions.md: whoever adds, changes or removes an arrival
 * first holds the locks of every base it lists (after the alliance, if any), then the locks of map
 * points, then its row. Nothing that holds a point's lock or an arrival's row locks a base.
 */
export type ArrivalRepository = {
    /**
     * Adds an arrival. The caller already holds the locks of every base it lists; this takes the
     * lock of its map point, so it waits for an arrival at the point that is being applied, and
     * such an arrival waits for it. Throws for one that involves no base and no point.
     */
    add(arrival: ScheduledArrival): Promise<void>;
    /** Reads it without locking anything; null when it's gone. */
    findById(id: string): Promise<ScheduledArrival | null>;
    /**
     * Locks its row until the transaction ends and reads it as it is then; null when it's gone.
     * Taken after the locks of its bases and of map points.
     */
    lockById(id: string): Promise<ScheduledArrival | null>;
    /**
     * Locks the map points until the transaction ends, after the bases and before any arrival
     * row, in an order of their own so that two lockers never wait for each other in a circle.
     * They are no rows: two points may share a lock, which only makes one wait for the other.
     */
    lockPoints(points: ReadonlyArray<MapPoint>, wait?: LockWait): Promise<void>;
    /** Deletes it; returns whether it was there. */
    remove(id: string): Promise<boolean>;
    /**
     * Whether an arrival that comes before this one (see compareScheduledArrivals) lists one of
     * the bases or is at one of the points of `involvement`: then this one has to wait for it. It
     * looks at no more than the first such arrival of each base and point.
     */
    hasEarlier(arrival: ScheduledArrival, involvement: Involvement): Promise<boolean>;
    /**
     * Arrivals due by `now` of the given kinds that nothing earlier holds back (no arrival before
     * them lists one of their bases or is at their map point), first to last. Whether they can
     * still be applied is decided again under their locks (see hasEarlier), with the places their
     * kinds add.
     */
    due(query: DueQuery): Promise<Array<ScheduledArrival>>;
    /** How many arrivals of each kind not in `kinds` are due by `now`. */
    dueOfOtherKinds(
        now: Date,
        kinds: ReadonlyArray<string>
    ): Promise<Array<{ kind: string; count: number }>>;
    /**
     * Arrivals due by `now` that list one of the bases or are at one of the points of
     * `involvement`, first to last, at most `limit`: a base's overdue arrivals, with the places
     * it is involved at (see involvementOf in application).
     */
    overdueInvolving(
        involvement: Involvement,
        now: Date,
        limit: number
    ): Promise<Array<ScheduledArrival>>;
};
