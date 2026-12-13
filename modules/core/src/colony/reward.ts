import type { ContentPack, Reward } from "../content/content-pack.js";
import { addAmounts, type Amounts } from "../shared/amounts.js";
import type { Colony } from "./colony.js";
import { creditResources } from "./economy.js";
import { addItems } from "./inventory.js";

export type CreditedReward = { resources: Amounts; debtPaid: Amounts; items: Amounts };
export type RewardCredit = CreditedReward & { colony: Colony };
export type CountRewardCredit = CreditedReward & { target: number };
export type RewardClawback = { colony: Colony; unrecoveredItems: Amounts };

/** Credits `rewards` to the colony: resources through the economy, items in full. */
export function creditRewards(
    pack: ContentPack,
    colony: Colony,
    rewards: Array<Reward>
): RewardCredit {
    const resources: Amounts = {};
    let items: Record<string, number> = {};
    for (const reward of rewards) {
        for (const [resourceId, amount] of Object.entries(reward.resources)) {
            resources[resourceId] = (resources[resourceId] ?? 0) + amount;
        }
        items = addItems(items, reward.items);
    }

    const credit = creditResources(pack, colony, resources);

    return {
        colony: { ...credit.colony, items: addItems(colony.items, items) },
        resources: credit.added,
        debtPaid: credit.debtPaid,
        items,
    };
}

/** Recovers what was actually granted, including debt repaid. Missing items create no debt. */
export function clawBackRewards(colony: Colony, credits: Array<CreditedReward>): RewardClawback {
    if (credits.length === 0) {
        return { colony, unrecoveredItems: {} };
    }

    const resources = { ...colony.resources };
    const debt = { ...colony.debt };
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

    const items = { ...colony.items };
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

    return { colony: { ...colony, resources, debt, items }, unrecoveredItems };
}
