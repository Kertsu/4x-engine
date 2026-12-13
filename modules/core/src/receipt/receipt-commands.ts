import type { Colony } from "../colony/colony.js";
import { clawBackRewards, creditRewards, type RewardClawback } from "../colony/reward.js";
import type { ContentPack, Product } from "../content/content-pack.js";
import {
    clawBackEventTiers,
    retractEventPoints,
    type EventContribution,
    type EventTierScore,
} from "../event/event.js";
import { applyColonyFact, recordColonyFact } from "../fact/record-fact.js";
import { retractQuestProgress } from "../quest/quest.js";
import { addAmounts } from "../shared/amounts.js";
import type { ReceiptGrant } from "./receipt.js";

/** Grants the resolved product to a colony already settled to `now` and records its fact. */
export function grantReceipt(
    pack: ContentPack,
    settled: Colony,
    product: Product,
    provider: string,
    now: Date
): { colony: Colony; grant: ReceiptGrant } {
    const {
        colony,
        resources: amounts,
        debtPaid,
        items,
    } = creditRewards(pack, settled, [product.reward]);
    const scored = applyColonyFact(pack, colony, {
        kind: "receipt.granted",
        occurredAt: now,
        attributes: { provider, productId: product.id, amounts },
    });

    return {
        colony: scored.colony,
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
    colony: Colony,
    grant: Pick<ReceiptGrant, "amounts" | "debtPaid" | "items">
): RewardClawback {
    return clawBackRewards(colony, [{ ...grant, resources: grant.amounts }]);
}

type RetractionOptions = { at: Date; unfinalizedEventPoints: Array<EventContribution> };

/** Recovers direct credits, points and personal rewards. Alliance tiers use the new shared total. */
export function retractReceipt(
    colony: Colony,
    grant: Omit<ReceiptGrant, "eventPoints">,
    { at, unfinalizedEventPoints }: RetractionOptions
): RewardClawback {
    const receipt = clawBackReceipt(colony, grant);
    const retracted = retractEventPoints(receipt.colony, unfinalizedEventPoints);
    const personallyReduced = new Set(
        unfinalizedEventPoints
            .filter((entry) => entry.personalPoints > 0)
            .map((entry) => entry.windowId)
    );
    const scores: Array<EventTierScore> = retracted.events.flatMap(({ window, points }) =>
        personallyReduced.has(window.id) ? [{ windowId: window.id, scope: "personal", points }] : []
    );
    const tiers = clawBackEventTiers(retracted, scores);
    const quests = retractQuestProgress(tiers.colony, grant.questProgress, at);

    return {
        colony: quests.colony,
        unrecoveredItems: addAmounts(
            addAmounts(receipt.unrecoveredItems, tiers.unrecoveredItems),
            quests.unrecoveredItems
        ),
    };
}

/** Records the void once recovery is complete, at the reconciliation time. */
export function recordReceiptVoid(
    pack: ContentPack,
    colony: Colony,
    productId: string,
    at: Date
): Colony {
    return recordColonyFact(pack, colony, {
        kind: "receipt.voided",
        occurredAt: at,
        attributes: { productId },
    });
}
