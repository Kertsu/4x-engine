import type { TimeSettings } from "../content/content-pack.js";
import { WEEKDAYS } from "../content/content-schemas.js";
import { MS_PER_HOUR, MS_PER_SECOND, SECONDS_PER_DAY } from "../shared/time.js";

const DAYS_PER_WEEK = WEEKDAYS.length;

export type GamePeriodKind = "daily" | "weekly" | "monthly";

/** Includes `startsAt` but not `endsAt`, which is the start of the next period. */
export type GamePeriod = { startsAt: Date; endsAt: Date };

/**
 * The game day, week or month containing `at`. This is the only place that works one out. No two
 * periods of a kind start at the same moment, so `startsAt` can be stored to tell them apart.
 */
export function gamePeriodAt(kind: GamePeriodKind, time: TimeSettings, at: Date): GamePeriod {
    // Before the day's hour it's still the day before, also across a week, month or year.
    const date = new Date(at.getTime() - time.dayStartsAtHourUtc * MS_PER_HOUR);
    const day = date.getUTCDate();

    /** The start of a day of this month. Days outside the month fall in the one before or after. */
    const startOf = (dayOfMonth: number, monthsAhead = 0) =>
        new Date(
            Date.UTC(
                date.getUTCFullYear(),
                date.getUTCMonth() + monthsAhead,
                dayOfMonth,
                time.dayStartsAtHourUtc
            )
        );

    if (kind === "daily") {
        return { startsAt: startOf(day), endsAt: startOf(day + 1) };
    }
    if (kind === "weekly") {
        const daysIntoWeek =
            (date.getUTCDay() + DAYS_PER_WEEK - WEEKDAYS.indexOf(time.weekStartsOn)) %
            DAYS_PER_WEEK;
        const firstDay = day - daysIntoWeek;
        return { startsAt: startOf(firstDay), endsAt: startOf(firstDay + DAYS_PER_WEEK) };
    }
    return { startsAt: startOf(1), endsAt: startOf(1, 1) };
}

/**
 * Whether something done at `doneAt` counts for the game period of `kind` at `now`: it was done
 * in that period or a later one. Later happens when another server's clock is ahead and did it
 * in the next period already: that period counts, so a server that is behind never lets it be
 * done again for the period that just ended. periodCountAt has the same rule for counts.
 */
export function doneInPeriodOrLater(
    kind: GamePeriodKind,
    time: TimeSettings,
    doneAt: Date,
    now: Date
): boolean {
    return doneAt >= gamePeriodAt(kind, time, now).startsAt;
}

/** How many game days later `to` is than `from`: 0 on the same day, 1 on the next. */
export function gameDaysBetween(time: TimeSettings, from: Date, to: Date): number {
    const [first, last] = [from, to].map((at) =>
        gamePeriodAt("daily", time, at).startsAt.getTime()
    );
    return (last - first) / (SECONDS_PER_DAY * MS_PER_SECOND);
}
