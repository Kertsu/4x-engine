import type { LockWait } from "../base/base-repository.js";
import type {
    ArrivalPlace,
    ArrivalTries,
    Involvement,
    ListedArrival,
    MapPoint,
    ScheduledArrival,
} from "./arrival.js";

/** A failure to note with its arrival; see ArrivalRepository.recordFailure. */
export type ArrivalFailureNote = Pick<ArrivalTries, "lastError" | "failedAt" | "group"> & {
    /** Not tried again before then. */
    retryAt: Date;
    /** Whether it counts as a try: not a time limit, nor a failure while its kind is paused. */
    counted: boolean;
    /** Whether it ran past a time limit: then it isn't one of its failures either. */
    timedOut: boolean;
};

/** What a server saw of an arrival's failures when it tried it; see recordFailure. */
export type SeenFailures = { tries: number; failedAt: Date | null };

/** How an arrival was ended instead of applied: after failing too often, or by an operator. */
export type ArrivalEnding = "failed" | "cancelled";

/** An arrival for operators: on the list, failing or not, or ended, with its last error. */
export type ArrivalRecord = ScheduledArrival & {
    tries: number;
    lastError: string | null;
    failedAt: Date | null;
    /** While it is on the list and failing: since when, from its first failure. */
    failingSince: Date | null;
    /** While it is on the list and failing: not tried again before then. */
    retryAt: Date | null;
    /** Once it was ended: how and when. */
    ended: { how: ArrivalEnding; at: Date } | null;
};

/** A page of arrivals for operators, first to last; see ArrivalRepository.page. */
export type ArrivalPageQuery = {
    /** Only those failing or ended; otherwise those on the list. */
    failed: boolean;
    /** After this one, for the next page. */
    after: ArrivalPlace | null;
    limit: number;
};

/** Which due arrivals to take; see ArrivalRepository.due and dueRetries. */
export type DueQuery = {
    /** By the clock of the server that asks. */
    now: Date;
    /** The kinds this server can apply. */
    kinds: ReadonlyArray<string>;
    /** Left out, such as those that already failed or were busy in this pass. */
    skipIds: ReadonlyArray<string>;
    /** How many at most: of all, or for dueRetries of each kind's each group. */
    limit: number;
};

/** When a kind's resting arrivals may be woken; see ArrivalRepository.wake. */
export type WakeClaim = {
    /** Only if they weren't woken after this, so that wake-ups of a kind come so far apart. */
    wokenBefore: Date;
    /**
     * Only once its pause has run out by `now`, and if they weren't woken since: when it ended,
     * not because one of them was applied.
     */
    pauseEnded: boolean;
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
     * Adds an arrival. The caller already holds the locks of every base it lists; this shares the
     * lock of its map point (see sharePoint), so it waits for an arrival at the point that is being
     * applied, and such an arrival waits for it. Throws for one that involves no base and no point.
     */
    add(arrival: ScheduledArrival): Promise<void>;
    /** Reads it without locking anything; null when it's gone. */
    findById(id: string): Promise<ListedArrival | null>;
    /**
     * Locks its row until the transaction ends and reads it as it is then; null when it's gone.
     * Taken after the locks of its bases and of map points.
     */
    lockById(id: string): Promise<ListedArrival | null>;
    /**
     * Locks the map points until the transaction ends, after the bases and before any arrival
     * row, in an order of their own so that two lockers never wait for each other in a circle.
     * They are no rows: two points may share a lock, which only makes one wait for the other.
     */
    lockPoints(points: ReadonlyArray<MapPoint>, wait?: LockWait): Promise<void>;
    /**
     * Shares the lock of a map point until the transaction ends, at the same place in the order, for
     * whoever adds an arrival there: they don't wait for each other, only for whoever has it with
     * lockPoints, who waits for them and goes before those who ask to share it later. Never call
     * lockPoints for the point after it: two who share it would wait for each other in a circle.
     */
    sharePoint(point: MapPoint): Promise<void>;
    /** Deletes it; returns whether it was there. */
    remove(id: string): Promise<boolean>;
    /**
     * Adds a base to those it lists, such as one that joins a rally; returns whether it was there.
     * The caller holds the locks of the base and of every base it lists.
     */
    addBase(id: string, baseId: string): Promise<boolean>;
    /** Takes a base off those it lists, under the same locks. */
    removeBase(id: string, baseId: string): Promise<void>;
    /**
     * Whether an arrival that comes before this one (see compareScheduledArrivals) lists one of
     * the bases or is at one of the points of `involvement`: then this one has to wait for it. It
     * looks at no more than the first such arrival of each base and point.
     */
    hasEarlier(arrival: ScheduledArrival, involvement: Involvement): Promise<boolean>;
    /**
     * Arrivals due by `now` of the given kinds that never failed and that nothing earlier holds
     * back (no arrival before them lists one of their bases or is at their map point, failing or
     * not), first to last. Whether they can still be applied is decided again under their locks
     * (see hasEarlier), with the places their kinds add.
     */
    due(query: DueQuery): Promise<Array<ListedArrival>>;
    /**
     * The same for those that failed before and whose next try has come by `now`, by their next
     * try: the first `limit` of each kind's each FailureGroup, in one query.
     */
    dueRetries(query: DueQuery): Promise<Array<ListedArrival>>;
    /** When the first arrival on the list is due, of any kind, also one still to come. */
    earliestDue(): Promise<Date | null>;
    /** How many arrivals of each kind not in `kinds` are due by `now`. */
    dueOfOtherKinds(
        now: Date,
        kinds: ReadonlyArray<string>
    ): Promise<Array<{ kind: string; count: number }>>;
    /**
     * Arrivals that list one of the bases or are at one of the points of `involvement`, before
     * `before` if given (see endOf for "due by"), first to last, at most `limit`: a base's overdue
     * arrivals, with the places it is involved at (see involvementOf in application). It reads
     * the first `limit` of each base and point from its index, in one query.
     */
    overdueInvolving(
        involvement: Involvement,
        before: ArrivalPlace | null,
        limit: number
    ): Promise<Array<ListedArrival>>;
    /**
     * Notes a failure, unless another one was noted since it saw `seen`: two servers that fail it
     * at once note one failure, which adds one to its tries if it counted, and to its failures if
     * it wasn't a time limit; neither grows past the largest `integer`. Returns whether it noted it.
     * Takes the row's lock only: it changes no base the arrival lists. The try that failed holds it
     * already, as a rule. A note in another transaction never waits for it: a row that is locked is
     * being tried, ended or recalled, and whoever does that notes how it went.
     */
    recordFailure(id: string, seen: SeenFailures, note: ArrivalFailureNote): Promise<boolean>;
    /**
     * How many arrivals of the kind are failing now, failed and not yet applied or ended, other
     * than `exceptId` if given.
     */
    countFailing(kind: string, exceptId?: string): Promise<number>;
    /** Until when a pause of the kind holds; null for none. */
    pausedUntil(kind: string): Promise<Date | null>;
    /**
     * The same, and takes the pause's lock until the transaction ends. Whoever holds it waits for
     * no other lock, so it may be taken while an arrival's row is held. A failure noted and a
     * wake-up of the kind (see wake) come one after the other, and a failure sees a pause that
     * another server holds meanwhile.
     */
    lockPause(kind: string): Promise<Date | null>;
    /**
     * Holds a pause of the kind until `until`, or longer if it already holds longer, and takes
     * its lock, as lockPause does.
     */
    holdPause(kind: string, until: Date): Promise<void>;
    /**
     * Wakes the kind's resting arrivals (see isResting): they are due for their next try at `now`.
     * Only if `claim` allows, which is noted on the kind's pause: without a pause there is nothing
     * to wake. Takes the pause's lock first, then the rows, and passes over rows locked now, which
     * are being tried, ended or recalled; those rest as they would. Returns how many it woke, or
     * null when `claim` didn't allow it.
     */
    wake(kind: string, now: Date, claim: WakeClaim): Promise<number | null>;
    /** The kinds whose pause ran out by `now` and whose arrivals weren't woken since. */
    endedPauses(now: Date): Promise<Array<string>>;
    /**
     * Takes it off the list and keeps it with its tries among the ended ones, so it holds nothing
     * back from now on. The caller holds its locks, as for applying it.
     */
    end(arrival: ListedArrival, how: ArrivalEnding, endedAt: Date): Promise<void>;
    /** A page of arrivals for operators, by due time, then rank and id (see ArrivalPageQuery). */
    page(query: ArrivalPageQuery): Promise<Array<ArrivalRecord>>;
    /** Deletes the ended arrivals ended before `before`; returns how many. */
    pruneEnded(before: Date): Promise<number>;
};
