import type { ContentPack, Reward } from "../content/content-pack.js";
import type { Amounts } from "../shared/amounts.js";
import type { Colony } from "./colony.js";
import { creditResources } from "./economy.js";
import { addItems } from "./inventory.js";

export type CreditedReward = { resources: Amounts; debtPaid: Amounts; items: Amounts };
export type RewardCredit = CreditedReward & { colony: Colony };

/** Credits `rewards` to the colony: resources through the economy, items in full. */
export function creditRewards(pack: ContentPack, colony: Colony, rewards: Reward[]): RewardCredit {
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
