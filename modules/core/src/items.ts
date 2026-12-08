import { mapValues } from "es-toolkit";

import { activePerks, addCapped, type Colony, settle } from "./colony.js";
import { CombatErrors } from "./combat.js";
import type { ContentPack, ItemDef } from "./content.js";
import { defineErrors } from "./errors.js";

export const ItemErrors = defineErrors({
    UNKNOWN_ITEM: "invalid",
    INSUFFICIENT_ITEMS: "conflict",
    INVALID_TARGET: "invalid",
});

export type QueueKind = "build" | "training" | "research";

/** A running job: its queue and its index in that queue, oldest first. */
export type JobTarget = { queue: QueueKind; index: number };

const QUEUES = {
    build: "buildQueue",
    training: "trainingQueue",
    research: "researchQueue",
} as const satisfies Record<QueueKind, keyof Colony>;

/** Ends the target job `seconds` sooner, never before `now`; settling then completes it if due. */
function speedUp(
    c: Colony,
    queue: QueueKind | "any",
    seconds: number,
    target: JobTarget | undefined,
    now: Date
): Colony {
    if (!target || (queue !== "any" && target.queue !== queue)) {
        throw ItemErrors.INVALID_TARGET(`needs a running ${queue === "any" ? "" : `${queue} `}job`);
    }
    const key = QUEUES[target.queue];
    const jobs: { endsAt: Date }[] = c[key];
    const job = jobs[target.index];
    if (!job) {
        throw ItemErrors.INVALID_TARGET("no such job");
    }
    const endsAt = new Date(Math.max(now.getTime(), job.endsAt.getTime() - seconds * 1000));
    return { ...c, [key]: jobs.map((j) => (j === job ? { ...j, endsAt } : j)) };
}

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

/**
 * How many items to use at once (default 1; every one asked for is spent), and for a speed-up
 * the running job it targets.
 */
export type UseItemOptions = { count?: number; target?: JobTarget };

/**
 * Uses `count` of an item from a colony's inventory, settled to `now`, and applies its effect
 * `count` times. Throws INVALID_COUNT unless count is a positive integer. A speed-up needs
 * `target`, a running job in its queue (INVALID_TARGET otherwise), and ends it `count × seconds`
 * sooner.
 */
export function useItem(
    pack: ContentPack,
    colony: Colony,
    itemId: string,
    now: Date,
    { count = 1, target }: UseItemOptions = {}
): Colony {
    const def = itemDef(pack, itemId);
    if (!Number.isInteger(count) || count < 1) {
        throw CombatErrors.INVALID_COUNT();
    }
    // Re-using a perk restarts it, so more than one at a time would only be wasted.
    if (def.effect.type === "perk" && count > 1) {
        throw CombatErrors.INVALID_COUNT("perks are used one at a time");
    }
    const settled = settle(pack, colony, now);
    const c = { ...settled, items: deductItems(settled.items, { [itemId]: 1 }, count) };
    const e = def.effect;
    if (e.type === "speedup") {
        return settle(pack, speedUp(c, e.queue, e.seconds * count, target, now), now);
    }
    if (e.type === "perk") {
        // One perk per group: re-using an active one restarts it, never stacks or extends it.
        const group = e.group ?? itemId;
        const groupOf = (iid: string) => {
            const x = pack.items.find((i) => i.id === iid)?.effect;
            return x?.type === "perk" ? (x.group ?? iid) : iid;
        };
        const perks = activePerks(c, now).filter((p) => groupOf(p.itemId) !== group);
        const endsAt = new Date(now.getTime() + e.seconds * 1000);
        return { ...c, perks: [...perks, { itemId, startedAt: now, endsAt }] };
    }
    const amounts = mapValues(e.amounts, (n) => n * count);
    return { ...c, resources: addCapped(pack, c, amounts).resources };
}
