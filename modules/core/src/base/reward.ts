import type { ContentPack, Reward } from "../content/content-pack.js";
import { addAmounts, type Amounts } from "../shared/amounts.js";
import type { Base } from "./base.js";
import { creditResources } from "./economy.js";
import { addItems } from "./inventory.js";

export type CreditedReward = { resources: Amounts; debtPaid: Amounts; items: Amounts };
export type RewardCredit = CreditedReward & { base: Base };
export type CountRewardCredit = CreditedReward & { target: number };
export type RewardClawback = { base: Base; unrecoveredItems: Amounts };

/** Credits `rewards` to the base: resources through the economy, items in full. */
export function creditRewards(pack: ContentPack, base: Base, rewards: Array<Reward>): RewardCredit {
    const resources: Amounts = {};
    let items: Record<string, number> = {};
    for (const reward of rewards) {
        for (const [resourceId, amount] of Object.entries(reward.resources)) {
            resources[resourceId] = (resources[resourceId] ?? 0) + amount;
        }
        items = addItems(items, reward.items);
    }

    const credit = creditResources(pack, base, resources);

    return {
        base: { ...credit.base, items: addItems(base.items, items) },
        resources: credit.added,
        debtPaid: credit.debtPaid,
        items,
    };
}

/** Recovers what was actually granted, including debt repaid. Missing items create no debt. */
export function clawBackRewards(base: Base, credits: Array<CreditedReward>): RewardClawback {
    if (credits.length === 0) {
        return { base, unrecoveredItems: {} };
    }

    const resources = { ...base.resources };
    const debt = { ...base.debt };
    const resourcesToRecover = credits.reduce<Amounts>(
        (total, credit) => addAmounts(addAmounts(total, credit.resources), credit.debtPaid),
        {}
    );
    for (const [resourceId, amount] of Object.entries(resourcesToRecover)) {
        if (amount > 0) {
            const held = resources[resourceId] ?? 0;
            const recovered = Math.min(held, amount);
            if (recovered > 0) {
                resources[resourceId] = held - recovered;
            }
            if (recovered < amount) {
                debt[resourceId] = (debt[resourceId] ?? 0) + amount - recovered;
            }
        }
    }

    const items = { ...base.items };
    const unrecoveredItems: Amounts = {};
    const itemsToRecover = credits.reduce<Amounts>(
        (total, credit) => addAmounts(total, credit.items),
        {}
    );
    for (const [itemId, amount] of Object.entries(itemsToRecover)) {
        const held = items[itemId] ?? 0;
        const recovered = Math.min(held, amount);
        if (held === recovered) {
            delete items[itemId];
        } else {
            items[itemId] = held - recovered;
        }
        if (recovered < amount) {
            unrecoveredItems[itemId] = amount - recovered;
        }
    }

    return { base: { ...base, resources, debt, items }, unrecoveredItems };
}
