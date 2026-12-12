import type { Colony } from "../colony/colony.js";
import { clawBackReward, creditRewards, type RewardClawback } from "../colony/reward.js";
import type { ContentPack, Product } from "../content/content-pack.js";
import { applyColonyFact } from "../fact/record-fact.js";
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
    return clawBackReward(colony, { ...grant, resources: grant.amounts });
}
