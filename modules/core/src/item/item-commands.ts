import { mapValues } from "es-toolkit";

import type { Base } from "../base/base.js";
import { creditResources } from "../base/economy.js";
import { deductItems } from "../base/inventory.js";
import { speedUpQueuedJob } from "../base/queue-speedup.js";
import { isValidCount } from "../combat/army.js";
import { CombatErrors } from "../combat/combat-errors.js";
import type { ContentPack, ItemDef, ItemEffect } from "../content/content-pack.js";
import { recordBaseFact } from "../fact/record-fact.js";
import { unlockCosmetic } from "../profile/base-profile.js";
import { settle } from "../settle/settle.js";
import { addSeconds } from "../shared/time.js";
import { awardVipPoints } from "../vip/vip-commands.js";
import { ItemErrors } from "./item-errors.js";
import { activePerks, perkEffectOf, type PerkEffect } from "./perk.js";

export type QueueKind = "build" | "training" | "heal" | "research";

/** A running job: its queue and its id. Its place in the queue changes when another job ends. */
export type JobTarget = { queue: QueueKind; jobId: string };

/**
 * How many items to use at once (default 1; every one asked for is spent), and for a speed-up
 * the running job it targets.
 */
export type UseItemOptions = { count?: number; target?: JobTarget };

type SpeedupEffect = Extract<ItemEffect, { type: "speedup" }>;

const QUEUE_FIELDS = {
    build: "buildQueue",
    training: "trainingQueue",
    heal: "healQueue",
    research: "researchQueue",
} as const satisfies Record<QueueKind, keyof Base>;

/**
 * Uses `count` of an item from a base's inventory, settled to `now`, applies its effect `count`
 * times and records an `item.used` fact at `now`. A speed-up needs `target`, a running job in its
 * queue, and ends it `count × seconds` sooner.
 *
 * Throws `UNKNOWN_ITEM`, `INVALID_COUNT` unless count is a positive integer (and 1 for perks and
 * unlocks), `INSUFFICIENT_ITEMS`, `ALREADY_UNLOCKED` for a cosmetic already usable, and
 * `INVALID_TARGET` for a speed-up without a running job to target, also when that job has ended.
 */
export function useItem(
    pack: ContentPack,
    base: Base,
    itemId: string,
    now: Date,
    { count = 1, target }: UseItemOptions = {}
): Base {
    const item = getItem(pack, itemId);

    if (!isValidCount(count)) {
        throw CombatErrors.INVALID_COUNT();
    }
    const effect = item.effect;
    if ((effect.type === "perk" || effect.type === "unlock") && count > 1) {
        throw CombatErrors.INVALID_COUNT(`${effect.type} items are used one at a time`);
    }

    const settled = settle(pack, base, now);
    const used = applyEffect(pack, settled, itemId, effect, now, { count, target });

    return recordBaseFact(pack, used, {
        kind: "item.used",
        occurredAt: now,
        attributes: { itemId, count },
    });
}

/** Spends `count` of the item from a settled base and applies its effect `count` times. */
function applyEffect(
    pack: ContentPack,
    settled: Base,
    itemId: string,
    effect: ItemEffect,
    now: Date,
    { count, target }: { count: number; target: JobTarget | undefined }
): Base {
    if (effect.type === "unlock") {
        const profile = unlockCosmetic(pack, settled.profile, effect.slot, effect.id);
        return { ...settled, profile, items: deductItems(settled.items, { [itemId]: 1 }) };
    }
    const spent = { ...settled, items: deductItems(settled.items, { [itemId]: 1 }, count) };

    if (effect.type === "speedup") {
        return speedUp(pack, spent, effect, count, target, now);
    }
    if (effect.type === "perk") {
        return startPerk(pack, spent, itemId, effect, now);
    }
    if (effect.type === "vipPoints") {
        return awardVipPoints(pack, spent, effect.amount * count, now);
    }

    const amounts = mapValues(effect.amounts, (amount) => amount * count);
    return creditResources(pack, spent, amounts).base;
}

/** Throws `UNKNOWN_ITEM` for an item the pack doesn't have. */
function getItem(pack: ContentPack, itemId: string): ItemDef {
    const item = pack.items.find((candidate) => candidate.id === itemId);

    if (!item) {
        throw ItemErrors.UNKNOWN_ITEM(`unknown item "${itemId}"`);
    }

    return item;
}

/**
 * Ends the target job `count × seconds` sooner, never before `now`; settling then completes it
 * if due.
 */
function speedUp(
    pack: ContentPack,
    base: Base,
    effect: SpeedupEffect,
    count: number,
    target: JobTarget | undefined,
    now: Date
): Base {
    if (!target || (effect.queue !== "any" && target.queue !== effect.queue)) {
        const queueName = effect.queue === "any" ? "" : `${effect.queue} `;
        throw ItemErrors.INVALID_TARGET(`needs a running ${queueName}job`);
    }

    const field = QUEUE_FIELDS[target.queue];
    const job = base[field].find(({ id }) => id === target.jobId);
    if (!job) {
        throw ItemErrors.INVALID_TARGET("no such job");
    }

    return speedUpQueuedJob(pack, base, field, job, effect.seconds * count, now);
}

/** One perk per group: re-using an active one restarts it, never stacks or extends it. */
function startPerk(
    pack: ContentPack,
    base: Base,
    itemId: string,
    effect: PerkEffect,
    now: Date
): Base {
    const group = effect.group ?? itemId;
    const groupOf = (perkItemId: string) => perkEffectOf(pack, perkItemId)?.group ?? perkItemId;
    const otherPerks = activePerks(base, now).filter((perk) => groupOf(perk.itemId) !== group);

    return {
        ...base,
        perks: [...otherPerks, { itemId, startedAt: now, endsAt: addSeconds(now, effect.seconds) }],
    };
}
