import { compareDates, MS_PER_SECOND } from "../shared/time.js";

/** A point on one world's map, such as a spawn or a node: each world's map has its own. */
export type MapPoint = {
    worldId: string;
    /**
     * Unique among the map's points of every type, so a spawn and a node with the same id are two
     * points: `spawn:<id>`, `node:<id>`.
     */
    pointId: string;
};

/**
 * Where bases are involved: the bases themselves, and the places their troops are at, such as a
 * node they hold (a map point) or an ally's base they are stationed at (a base). An arrival at one
 * of those places involves them too, so it comes first if it is earlier.
 */
export type Involvement = {
    baseIds: ReadonlyArray<string>;
    points: ReadonlyArray<MapPoint>;
};

/** Both, each base and point once, bases ascending and points by world and id. */
export function mergeInvolvement(...parts: ReadonlyArray<Partial<Involvement>>): Involvement {
    const points = new Map<string, MapPoint>();
    for (const point of parts.flatMap((part) => part.points ?? [])) {
        points.set(`${point.worldId}/${point.pointId}`, point);
    }

    return {
        baseIds: [...new Set(parts.flatMap((part) => part.baseIds ?? []))].toSorted(),
        points: [...points.entries()]
            .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
            .map(([, point]) => point),
    };
}

/** Whether both name the same bases and points. */
export function sameInvolvement(left: Involvement, right: Involvement): boolean {
    const key = (involvement: Involvement) => JSON.stringify(mergeInvolvement(involvement));
    return key(left) === key(right);
}

/**
 * What happens at the same instant, first to last (decision 5 of the on-time arrivals): rallies
 * launching, gathering ending, reinforcements arriving, marches and rallies reaching a spawn or a
 * node, attacks and rallies reaching a base, transfers arriving, then scouts arriving. Arrivals of
 * one stage at one instant go by id.
 */
export const ARRIVAL_STAGES = [
    "rallyLaunch",
    "gatheringEnd",
    "reinforcement",
    "mapPoint",
    "base",
    "transfer",
    "scout",
] as const;

export type ArrivalStage = (typeof ARRIVAL_STAGES)[number];

/** Room between two stages' ranks, so a stage can go between two without renumbering saved rows. */
const RANK_STEP = 10;

/** The rank saved with an arrival of `stage`: a later stage has a higher one. */
export function stageRank(stage: ArrivalStage): number {
    return (ARRIVAL_STAGES.indexOf(stage) + 1) * RANK_STEP;
}

/**
 * A shared moment that is processed when it happens, once: one row of the scheduled list. It never
 * copies an army or a cargo; its kind keeps those in a row of its own (`detailId`).
 */
export type ScheduledArrival = {
    id: string;
    /** Which handler applies it, such as "transfer". */
    kind: string;
    /**
     * The stageRank of its stage. Saved with it, so that every server orders it the same way, also
     * one that doesn't know its kind.
     */
    rank: number;
    dueAt: Date;
    /** The bases it involves, ascending and each once. */
    baseIds: ReadonlyArray<string>;
    /** Where on a map it happens, if anywhere. */
    point: MapPoint | null;
    /** The id of the row with its details, in its kind's own table. */
    detailId: string | null;
};

/**
 * How an arrival has failed so far: kept with it, so that every server counts its tries together
 * and a restart forgets none. Errors that pass by themselves, such as a lost connection or a lock
 * that wasn't free, aren't noted at all; time limits and failures while its kind is paused are
 * noted, but are no try (see ArrivalService).
 */
export type ArrivalTries = {
    /** How many of its failures counted as tries, on any server. */
    tries: number;
    /**
     * How many times its kind failed it, on any server, also while its kind was paused: time
     * limits aren't counted. From MAX_TRIES on, while its kind is paused, it rests (see
     * RESTING_RETRY_MS).
     */
    failures: number;
    /** Which of its kind's queues for a next try it is in, by its last failure (see FailureGroup). */
    group: FailureGroup;
    /** What the last failure was, for operators: the error's reason and code, no values. */
    lastError: string;
    /** When it first failed: how long it has been failing. */
    firstFailedAt: Date;
    /** When it last failed. */
    failedAt: Date;
};

/**
 * How many counted tries of an arrival fail before it is ended safely (see ArrivalKind.end in
 * application): the last one at about 31 seconds after the first, with the waits between. It is
 * ended right after that last try failed, in the same pass, never without one. While its kind is
 * paused, nothing counts, and an arrival that has failed this often rests instead.
 */
export const MAX_TRIES = 6;

/**
 * The longest wait between two tries of a failing arrival that isn't resting: the wait after its
 * last try before it is ended, and between the tries of one that runs past time limits or whose
 * safe ending fails.
 */
export const LONGEST_RETRY_MS = 30 * MS_PER_SECOND;

/**
 * How long an arrival has been failing when it leaves `slow` for `slowForLong` (see FailureGroup),
 * if it runs past a time limit again: two or three tries at the default limit of a query.
 */
export const SLOW_FOR_LONG_MS = 45 * MS_PER_SECOND;

/**
 * The queues failed arrivals wait in for their next try, each kind with its own, so that those that
 * cost much or keep failing hold up no others (see ArrivalService.nextRetry in application). By
 * how it failed last, in the order they come in when the turn of several comes at once:
 *
 * - `brief`: its kind failed it, fewer than MAX_TRIES times: most work at the next try;
 * - `often`: its kind failed it that often, as those that rest;
 * - `slowOnce`: it ran past a time limit, and never failed before: most work at the next try too;
 * - `slow`: it ran past one, and had failed before, as many do while the database is slow;
 * - `slowForLong`: the same, SLOW_FOR_LONG_MS or longer after its first failure: it may never work.
 */
export const FAILURE_GROUPS = ["brief", "often", "slowOnce", "slow", "slowForLong"] as const;

export type FailureGroup = (typeof FAILURE_GROUPS)[number];

/**
 * Where an arrival waits after a failure: its kind's `failures` of it so far, with this one, and
 * how long ago its first one was, or null when this is its first.
 */
export function failureGroup({
    timedOut,
    failures,
    failingForMs,
}: {
    timedOut: boolean;
    failures: number;
    failingForMs: number | null;
}): FailureGroup {
    if (!timedOut) {
        return failures >= MAX_TRIES ? "often" : "brief";
    }
    if (failingForMs === null) {
        return "slowOnce";
    }
    return failingForMs >= SLOW_FOR_LONG_MS ? "slowForLong" : "slow";
}

/**
 * How long a resting arrival waits between two tries, about: one whose kind is paused, and which
 * has failed MAX_TRIES times, so it would be ended if its kind weren't paused. Spread out by its id
 * over RESTING_SPREAD_MS (see restingRetryMs), so that many that failed together don't come back
 * together. When its kind works again, they are woken at once (see ArrivalRepository.wake).
 */
export const RESTING_RETRY_MS = 5 * 60 * MS_PER_SECOND;

/** How far apart the rests of different arrivals lie, at most: half before, half after. */
export const RESTING_SPREAD_MS = 60 * MS_PER_SECOND;

/**
 * How long the arrival `id` rests: RESTING_RETRY_MS, moved by up to half RESTING_SPREAD_MS either
 * way by its id, so the same for it on every server.
 */
export function restingRetryMs(id: string): number {
    const share = Number.parseInt(id.replaceAll("-", "").slice(0, 8), 16) / 0x1_0000_0000;
    const offset = Number.isNaN(share) ? 0 : (share - 0.5) * RESTING_SPREAD_MS;
    return RESTING_RETRY_MS + Math.round(offset);
}

/**
 * Whether the arrival rests, or rested before its kind was woken: its next try was set further
 * than LONGEST_RETRY_MS after its last failure, which only a rest does.
 */
export function isResting({
    failure,
    retryAt,
}: Pick<ListedArrival, "failure" | "retryAt">): boolean {
    return (
        failure !== null &&
        retryAt !== null &&
        retryAt.getTime() - failure.failedAt.getTime() > LONGEST_RETRY_MS
    );
}

/** An arrival as the list holds it: with its failures, if any, and when it may be tried. */
export type ListedArrival = ScheduledArrival & {
    failure: ArrivalTries | null;
    /** Not tried before then, once it failed: its next try, or the end of its rest. */
    retryAt: Date | null;
};

/** Where an arrival stands in the order (see compareScheduledArrivals). */
export type ArrivalPlace = Pick<ScheduledArrival, "dueAt" | "rank" | "id">;

/** Above every stage's rank: the largest `smallint`. */
const LAST_RANK = 32_767;

/** The largest uuid, above every id. */
const LAST_ID = "ffffffff-ffff-ffff-ffff-ffffffffffff";

/**
 * The place right after every arrival due by `at`, and before every one due later: where a base
 * settled to `at` stands. An arrival at exactly `at` comes before it, so a base is never saved at
 * an arrival's time without it.
 */
export function endOf(at: Date): ArrivalPlace {
    return { dueAt: at, rank: LAST_RANK, id: LAST_ID };
}

/** What a kind gives to schedule an arrival; see scheduleArrival. */
export type ArrivalPlan = Omit<ScheduledArrival, "rank" | "baseIds"> & {
    stage: ArrivalStage;
    baseIds: Iterable<string>;
};

/** The arrival as it is saved: with the rank of its stage, and its bases ascending and each once. */
export function scheduleArrival({ stage, baseIds, ...plan }: ArrivalPlan): ScheduledArrival {
    return { ...plan, rank: stageRank(stage), baseIds: [...new Set(baseIds)].toSorted() };
}

/**
 * The order arrivals are processed in, the one place it is decided: by `dueAt`, then by the rank
 * of their stage (see ARRIVAL_STAGES), then by id. Ids are unique, so no two arrivals are equal,
 * and the order depends neither on when they were added nor on which server reads them.
 *
 * Ids compare as Postgres compares uuids, byte by byte, as long as they are lowercase, as
 * `randomUUID` makes them and Postgres returns them. So the list in the database is in this order
 * too (see ArrivalRepository).
 */
export function compareScheduledArrivals(left: ArrivalPlace, right: ArrivalPlace): number {
    return (
        compareDates(left.dueAt, right.dueAt) ||
        left.rank - right.rank ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    );
}
