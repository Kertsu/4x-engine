import { mapValues } from "es-toolkit";

import { addCapped, type Colony, settle } from "./colony.js";
import { CombatErrors } from "./combat.js";
import type { ContentPack, ItemDef } from "./content.js";
import { defineErrors } from "./errors.js";

export const ItemErrors = defineErrors({
    UNKNOWN_ITEM: "invalid",
    INSUFFICIENT_ITEMS: "conflict",
});

/** Returns items minus `times` × cost, or throws INSUFFICIENT_ITEMS. Counts never go below 0. */
export function deductItems(
    items: Record<string, number>,
    cost: Record<string, number>,
    times = 1
): Record<string, number> {
    const next = { ...items };
    for (const [iid, n] of Object.entries(cost)) {
        if ((next[iid] ?? 0) < n * times) {
            throw ItemErrors.INSUFFICIENT_ITEMS(`not enough ${iid}`);
        }
        next[iid] -= n * times;
    }
    return next;
}

function itemDef(pack: ContentPack, itemId: string): ItemDef {
    const def = pack.items.find((i) => i.id === itemId);
    if (!def) {
        throw ItemErrors.UNKNOWN_ITEM(`unknown item "${itemId}"`);
    }
    return def;
}

/** How many items to use at once (default 1); every one asked for is spent. */
export type UseItemOptions = { count?: number };

/**
 * Uses `count` of an item from a colony's inventory, settled to `now`, and applies its effect
 * `count` times. Throws INVALID_COUNT unless count is a positive integer.
 */
export function useItem(
    pack: ContentPack,
    colony: Colony,
    itemId: string,
    now: Date,
    { count = 1 }: UseItemOptions = {}
): Colony {
    const def = itemDef(pack, itemId);
    if (!Number.isInteger(count) || count < 1) {
        throw CombatErrors.INVALID_COUNT();
    }
    const c = settle(pack, colony, now);
    const items = deductItems(c.items, { [itemId]: 1 }, count);
    const e = def.effect;
    const amounts = mapValues(e.amounts, (n) => n * count);
    return { ...c, items, resources: addCapped(pack, c, amounts).resources };
}
