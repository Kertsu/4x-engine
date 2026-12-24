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
import { fileReport } from "../report/report.js";
import { addAmounts } from "../shared/amounts.js";
import type { Receipt, ReceiptGrant } from "./receipt.js";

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

/**
 * Gives a base settled to `at` what the void of `receipt` took from it, as a grant does: debt
 * first, then storage, items in full. No fact is recorded, so nothing scores for it, and the points
 * and progress that the void took stay gone. Files a `receipt.restored` report.
 *
 * `grant` is what the receipt holds from now on, for the void of another refund: the resources as
 * they were credited now, all items of the purchase, since the base has them or has used them, and
 * no points.
 */
export function giveBackReceipt(
    pack: ContentPack,
    settled: Base,
    receipt: Receipt,
    at: Date
): { base: Base; grant: ReceiptGrant } {
    const { provider, transactionId, productId, unrecoveredItems } = receipt;
    const takenItems = Object.fromEntries(
        Object.entries(receipt.items)
            .map(([itemId, count]) => [itemId, count - (unrecoveredItems[itemId] ?? 0)] as const)
            .filter(([, count]) => count > 0)
    );
    const {
        base,
        resources: amounts,
        debtPaid,
        items,
    } = creditRewards(pack, settled, [
        { resources: addAmounts(receipt.amounts, receipt.debtPaid), items: takenItems },
    ]);
    const reports = fileReport(base.reports, {
        id: `receipt-restored:${provider}:${transactionId}:${at.toISOString()}`,
        type: "receipt.restored",
        at,
        payload: {
            provider,
            transactionId,
            productId,
            reward: { resources: amounts, items },
            debtPaid,
        },
    });

    return {
        base: { ...base, reports },
        grant: { amounts, debtPaid, items: receipt.items, eventPoints: [], questProgress: [] },
    };
}

type RetractionOptions = { at: Date; unfinalizedEventPoints: Array<EventContribution> };

/**
 * Recovers direct credits, points and personal rewards. Alliance tiers use the new shared total.
 * `unrecoveredItems` are the receipt's own: what is missing of those rewards isn't in it.
 */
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

    return { base: quests.base, unrecoveredItems: receipt.unrecoveredItems };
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
