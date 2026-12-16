import type { Base } from "../base/base.js";
import { clawBackRewards, creditRewards, type RewardClawback } from "../base/reward.js";
import type { ContentPack, Product } from "../content/content-pack.js";
import {
    clawBackEventTiers,
    retractEventPoints,
    type EventContribution,
    type EventTierScore,
} from "../event/event.js";
import { applyBaseFact, recordBaseFact } from "../fact/record-fact.js";
import { retractQuestProgress } from "../quest/quest.js";
import { addAmounts } from "../shared/amounts.js";
import type { ReceiptGrant } from "./receipt.js";

/** Grants the resolved product to a base already settled to `now` and records its fact. */
export function grantReceipt(
    pack: ContentPack,
    settled: Base,
    product: Product,
    provider: string,
    now: Date
): { base: Base; grant: ReceiptGrant } {
    const {
        base,
        resources: amounts,
        debtPaid,
        items,
    } = creditRewards(pack, settled, [product.reward]);
    const scored = applyBaseFact(pack, base, {
        kind: "receipt.granted",
        occurredAt: now,
        attributes: { provider, productId: product.id, amounts },
    });

    return {
        base: scored.base,
        grant: {
            amounts,
            debtPaid,
            items,
            eventPoints: scored.eventPoints,
            questProgress: scored.questProgress,
        },
    };
}

/** Recovers a receipt's saved credits. The product need not still exist in the pack. */
export function clawBackReceipt(
    base: Base,
    grant: Pick<ReceiptGrant, "amounts" | "debtPaid" | "items">
): RewardClawback {
    return clawBackRewards(base, [{ ...grant, resources: grant.amounts }]);
}

type RetractionOptions = { at: Date; unfinalizedEventPoints: Array<EventContribution> };

/** Recovers direct credits, points and personal rewards. Alliance tiers use the new shared total. */
export function retractReceipt(
    base: Base,
    grant: Omit<ReceiptGrant, "eventPoints">,
    { at, unfinalizedEventPoints }: RetractionOptions
): RewardClawback {
    const receipt = clawBackReceipt(base, grant);
    const retracted = retractEventPoints(receipt.base, unfinalizedEventPoints);
    const personallyReduced = new Set(
        unfinalizedEventPoints
            .filter((entry) => entry.personalPoints > 0)
            .map((entry) => entry.windowId)
    );
    const scores: Array<EventTierScore> = retracted.events.flatMap(({ window, points }) =>
        personallyReduced.has(window.id) ? [{ windowId: window.id, scope: "personal", points }] : []
    );
    const tiers = clawBackEventTiers(retracted, scores);
    const quests = retractQuestProgress(tiers.base, grant.questProgress, at);

    return {
        base: quests.base,
        unrecoveredItems: addAmounts(
            addAmounts(receipt.unrecoveredItems, tiers.unrecoveredItems),
            quests.unrecoveredItems
        ),
    };
}

/** Records the void once recovery is complete, at the reconciliation time. */
export function recordReceiptVoid(
    pack: ContentPack,
    base: Base,
    productId: string,
    at: Date
): Base {
    return recordBaseFact(pack, base, {
        kind: "receipt.voided",
        occurredAt: at,
        attributes: { productId },
    });
}
