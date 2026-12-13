import type { Colony } from "../colony/colony.js";
import type { ContentPack, StoreOffer } from "../content/content-pack.js";
import { recordColonyFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import { vipStatus } from "./vip.js";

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
