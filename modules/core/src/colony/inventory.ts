import { ItemErrors } from "../item/item-errors.js";
import { addAmounts, type Amounts } from "../shared/amounts.js";
import { ColonyErrors } from "./colony-errors.js";

/** Adds `times` × `counts` to an inventory. */
export function addItems(items: Record<string, number>, counts: Record<string, number>, times = 1) {
    return addAmounts(items, counts, times);
}

/**
 * Returns resources minus `times` × cost.
 *
 * Throws `INSUFFICIENT_RESOURCES` when any resource falls short.
 */
export function deductResources(resources: Amounts, cost: Amounts, times = 1): Amounts {
    const remaining = { ...resources };

    for (const [resourceId, amount] of Object.entries(cost)) {
        const total = amount * times;
        if ((remaining[resourceId] ?? 0) < total) {
            throw ColonyErrors.INSUFFICIENT_RESOURCES(`not enough ${resourceId}`);
        }
        remaining[resourceId] = remaining[resourceId] - total;
    }

    return remaining;
}

/**
 * Returns items minus `times` × cost. Counts never go below 0.
 *
 * Throws `INSUFFICIENT_ITEMS` when any item falls short.
 */
export function deductItems(
    items: Record<string, number>,
    cost: Record<string, number>,
    times = 1
): Record<string, number> {
    const remaining = { ...items };

    for (const [itemId, count] of Object.entries(cost)) {
        if ((remaining[itemId] ?? 0) < count * times) {
            throw ItemErrors.INSUFFICIENT_ITEMS(`not enough ${itemId}`);
        }
        remaining[itemId] -= count * times;
    }

    return remaining;
}
