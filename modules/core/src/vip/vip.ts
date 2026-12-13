import type { Colony } from "../colony/colony.js";
import type { ContentPack } from "../content/content-pack.js";
import { gameDayAt } from "../shared/time.js";

export function vipStatus(pack: ContentPack, colony: Pick<Colony, "vipPoints">) {
    const levels = pack.vip?.levels;
    const level = levels?.findLastIndex(({ points }) => points <= colony.vipPoints) ?? 0;
    return { level, current: levels?.[level], next: levels?.[level + 1] };
}

export function hasClaimedVipDaily(
    pack: ContentPack,
    colony: Pick<Colony, "vipDailyClaimedAt">,
    now: Date
): boolean {
    if (!pack.vip || !colony.vipDailyClaimedAt) {
        return false;
    }
    const resetHour = pack.vip.dayResetHourUtc;
    return gameDayAt(colony.vipDailyClaimedAt, resetHour) === gameDayAt(now, resetHour);
}
