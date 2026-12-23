import type { Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import { doneInPeriodOrLater } from "../game-time/game-time.js";

export function vipStatus(pack: ContentPack, base: Pick<Base, "vipPoints">) {
    const levels = pack.vip?.levels;
    const level = levels?.findLastIndex(({ points }) => points <= base.vipPoints) ?? 0;
    return { level, current: levels?.[level], next: levels?.[level + 1] };
}

/**
 * What other players see of the base's VIP: its level now, or nothing in a pack without VIP or one
 * that doesn't make it public. Never the points.
 */
export function publicVip(pack: ContentPack, base: Pick<Base, "vipPoints">): { vipLevel?: number } {
    return pack.vip?.public ? { vipLevel: vipStatus(pack, base).level } : {};
}

/** Whether the daily reward was claimed this game day, or on a later one (see doneInPeriodOrLater). */
export function hasClaimedVipDaily(
    pack: ContentPack,
    base: Pick<Base, "vipDailyClaimedAt">,
    now: Date
): boolean {
    if (!pack.vip || !base.vipDailyClaimedAt) {
        return false;
    }
    return doneInPeriodOrLater("daily", pack.time, base.vipDailyClaimedAt, now);
}
