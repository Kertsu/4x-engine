import type { Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import { gameDayAt } from "../shared/time.js";

export function vipStatus(pack: ContentPack, base: Pick<Base, "vipPoints">) {
    const levels = pack.vip?.levels;
    const level = levels?.findLastIndex(({ points }) => points <= base.vipPoints) ?? 0;
    return { level, current: levels?.[level], next: levels?.[level + 1] };
}

export function hasClaimedVipDaily(
    pack: ContentPack,
    base: Pick<Base, "vipDailyClaimedAt">,
    now: Date
): boolean {
    if (!pack.vip || !base.vipDailyClaimedAt) {
        return false;
    }
    const resetHour = pack.vip.dayResetHourUtc;
    return gameDayAt(base.vipDailyClaimedAt, resetHour) === gameDayAt(now, resetHour);
}
