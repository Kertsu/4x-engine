import type { ContentPack, Reward } from "../content/content-pack.js";
import type { Amounts } from "../shared/amounts.js";
import type { Colony } from "./colony.js";
import { addCapped } from "./economy.js";
import { addItems } from "./inventory.js";

export type RewardCredit = { colony: Colony; resources: Amounts; items: Record<string, number> };

/** Credits `rewards` to the colony: resources up to the storage caps, items in full. */
export function creditRewards(pack: ContentPack, colony: Colony, rewards: Reward[]): RewardCredit {
    const resources: Amounts = {};
    let items: Record<string, number> = {};
    for (const reward of rewards) {
        for (const [resourceId, amount] of Object.entries(reward.resources)) {
            resources[resourceId] = (resources[resourceId] ?? 0) + amount;
        }
        items = addItems(items, reward.items);
    }

    const capped = addCapped(pack, colony, resources);

    return {
        colony: { ...colony, resources: capped.resources, items: addItems(colony.items, items) },
        resources: capped.added,
        items,
    };
}
