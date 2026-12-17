import type { TimeSettings } from "../content/content-pack.js";
import { gamePeriodAt, type GamePeriod, type GamePeriodKind } from "./game-time.js";

/**
 * How often something was done since `since`, such as buying one store offer: every one of the
 * `count` times was at or after `since`, and the last at `lastAt`. `since` is normally the start
 * of the game period the count was made in, so it says which period that was.
 */
export type PeriodCount = { since: Date; count: number; lastAt: Date };

/** How often it was done in `period`, the game period that counts now. */
export type PeriodTally = { period: GamePeriod; count: number };

/**
 * How often it was done in the current game period of `kind`, as far as `counted` tells.
 *
 * All of its count when it began in this period or later. Later happens when another server's
 * clock is ahead and counted in the next period already: that period is the one that counts,
 * so its count never starts from 0 again on a server that is behind. Otherwise the count is
 * from an earlier period or from another kind of period: 1 when the last time was in this one,
 * since only that one is known to be, and 0 when it wasn't.
 */
export function periodCountAt(
    time: TimeSettings,
    kind: GamePeriodKind,
    counted: PeriodCount | undefined,
    now: Date
): PeriodTally {
    const current = gamePeriodAt(kind, time, now);

    if (counted && counted.since >= current.startsAt) {
        return { period: gamePeriodAt(kind, time, counted.since), count: counted.count };
    }
    return { period: current, count: counted && counted.lastAt >= current.startsAt ? 1 : 0 };
}

/**
 * `counted` with one more time at `now`. With a `kind`, it counts in the period that counts now
 * (see periodCountAt). Without one it counts for good, from the first time on.
 */
export function countOnceMore(
    time: TimeSettings,
    kind: GamePeriodKind | undefined,
    counted: PeriodCount | undefined,
    now: Date
): PeriodCount {
    const lastAt = counted && counted.lastAt > now ? counted.lastAt : now;
    if (!kind) {
        const since = counted && counted.since < now ? counted.since : now;
        return { since, count: (counted?.count ?? 0) + 1, lastAt };
    }

    const { period, count } = periodCountAt(time, kind, counted, now);
    // The period that counts began with `counted` or before it, and then `counted` says when.
    const since = counted && counted.since >= period.startsAt ? counted.since : period.startsAt;
    return { since, count: count + 1, lastAt };
}
