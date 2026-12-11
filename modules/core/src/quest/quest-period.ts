import type { QuestDef, QuestPack } from "../content/content-pack.js";
import { WEEKDAYS } from "../content/content-schemas.js";
import { addSeconds, MS_PER_SECOND, SECONDS_PER_DAY } from "../shared/time.js";

const MS_PER_DAY = SECONDS_PER_DAY * MS_PER_SECOND;
const DAYS_PER_WEEK = WEEKDAYS.length;

export type QuestPeriod = { periodStart: Date; periodEnd: Date | null };

/** The half-open period containing `at`. Permanent quests use the epoch as their storage key. */
export function questPeriod(
    reset: QuestDef["reset"],
    settings: QuestPack["reset"],
    at: Date
): QuestPeriod {
    if (reset === "none") {
        return { periodStart: new Date(0), periodEnd: null };
    }

    const offset = settings.offsetSeconds * MS_PER_SECOND;
    const midnight = new Date(Math.floor((at.getTime() - offset) / MS_PER_DAY) * MS_PER_DAY);
    if (reset === "daily") {
        const periodStart = addSeconds(midnight, settings.offsetSeconds);
        return { periodStart, periodEnd: addSeconds(periodStart, SECONDS_PER_DAY) };
    }

    const daysSinceWeekStart =
        (midnight.getUTCDay() + DAYS_PER_WEEK - WEEKDAYS.indexOf(settings.weekStartsOn)) %
        DAYS_PER_WEEK;
    const periodStart = addSeconds(
        midnight,
        settings.offsetSeconds - daysSinceWeekStart * SECONDS_PER_DAY
    );
    return { periodStart, periodEnd: addSeconds(periodStart, DAYS_PER_WEEK * SECONDS_PER_DAY) };
}
