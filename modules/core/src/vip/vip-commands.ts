import type { Colony } from "../colony/colony.js";
import { creditRewards } from "../colony/reward.js";
import type { ContentPack, StoreOffer } from "../content/content-pack.js";
import { recordColonyFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import { VipErrors } from "./vip-errors.js";
import { hasClaimedVipDaily, vipStatus } from "./vip.js";

/**
 * Claims the current level's daily reward on a colony settled to `now`.
 * Throws `ALREADY_CLAIMED` for a repeat that game day, or `NO_VIP_DAILY_REWARD` when absent.
 */
export function claimVipDaily(pack: ContentPack, settled: Colony, now: Date): Colony {
    if (hasClaimedVipDaily(pack, settled, now)) {
        throw VipErrors.ALREADY_CLAIMED();
    }
    const { level, current } = vipStatus(pack, settled);
    if (!current?.dailyReward) {
        throw VipErrors.NO_VIP_DAILY_REWARD();
    }

    const credit = creditRewards(pack, settled, [current.dailyReward]);
    const claimed = { ...credit.colony, vipDailyClaimedAt: now };
    const scored = recordColonyFact(pack, claimed, {
        kind: "vip.dailyClaimed",
        occurredAt: now,
        attributes: { level },
    });
    return {
        ...scored,
        reports: fileReport(scored.reports, {
            id: `vip-daily:${now.toISOString()}`,
            type: "vip.dailyClaimed",
            at: now,
            payload: { level, reward: { resources: credit.resources, items: credit.items } },
        }),
    };
}

/** Awards the configured points for a successful premium-currency purchase. */
export function awardVipPurchasePoints(
    pack: ContentPack,
    colony: Colony,
    purchase: Pick<StoreOffer, "currency" | "price">,
    now: Date
): Colony {
    const rates = pack.vip?.pointsPerPremiumSpent;
    if (!rates || !Object.hasOwn(rates, purchase.currency)) {
        return colony;
    }
    return awardVipPoints(pack, colony, rates[purchase.currency] * purchase.price, now);
}

/** Adds points to the settled colony, recording one transition if it reaches a higher level. */
export function awardVipPoints(
    pack: ContentPack,
    colony: Colony,
    amount: number,
    now: Date
): Colony {
    if (!pack.vip || amount <= 0) {
        return colony;
    }

    const previousLevel = vipStatus(pack, colony).level;
    const credited = { ...colony, vipPoints: colony.vipPoints + amount };
    const { level } = vipStatus(pack, credited);
    if (level === previousLevel) {
        return credited;
    }

    const transition = { previousLevel, level, points: credited.vipPoints };
    const scored = recordColonyFact(pack, credited, {
        kind: "vip.levelUp",
        occurredAt: now,
        attributes: transition,
    });
    return {
        ...scored,
        reports: fileReport(scored.reports, {
            id: `vip-level:${level}`,
            type: "vip.levelUp",
            at: now,
            payload: transition,
        }),
    };
}
