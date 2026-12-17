import type { QuestDef, TimeSettings } from "../content/content-pack.js";
import { gamePeriodAt } from "../game-time/game-time.js";

export type QuestPeriod = { periodStart: Date; periodEnd: Date | null };

/** The half-open period containing `at`. Permanent quests use the epoch as their storage key. */
export function questPeriod(reset: QuestDef["reset"], time: TimeSettings, at: Date): QuestPeriod {
    if (reset === "none") {
        return { periodStart: new Date(0), periodEnd: null };
    }

    const { startsAt, endsAt } = gamePeriodAt(reset, time, at);
    return { periodStart: startsAt, periodEnd: endsAt };
}
