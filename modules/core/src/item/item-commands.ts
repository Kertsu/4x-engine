import { mapValues } from "es-toolkit";

import type { Base } from "../base/base.js";
import { creditResources } from "../base/economy.js";
import { addItems, deductItems } from "../base/inventory.js";
import { speedUpQueuedJob } from "../base/queue-speedup.js";
import { isValidCount } from "../combat/army.js";
import { CombatErrors } from "../combat/combat-errors.js";
import {
    gainCommanderXp,
    getCommander,
    ownedCommanders,
    ownsCommander,
    replaceCommander,
    unlockCommander,
} from "../commander/commander.js";
import type { ContentPack, ItemDef, ItemEffect } from "../content/content-pack.js";
import { openDrop, type DropOpening } from "../drop/drop-commands.js";
import { getDropTable, MAX_DROP_ROLLS } from "../drop/drop.js";
import { recordBaseFact } from "../fact/record-fact.js";
import type { RandomSource } from "../port/random-source.js";
import { unlockCosmetic } from "../profile/base-profile.js";
import { settle } from "../settle/settle.js";
import { addSeconds } from "../shared/time.js";
import { awardVipPoints } from "../vip/vip-commands.js";
import { ItemErrors } from "./item-errors.js";
import { activePerks, perkEffectOf, type PerkEffect } from "./perk.js";

export type QueueKind = "build" | "training" | "heal" | "research";

/** A running job: its queue and its id. Its place in the queue changes when another job ends. */
export type JobTarget = { queue: QueueKind; jobId: string };

/** A commander the base owns. */
export type CommanderTarget = { commanderId: string };

export type ItemTarget = JobTarget | CommanderTarget;

/**
 * How many items to use at once (default 1; every one asked for is spent), what they are used on
 * (the running job of a speed-up, the commander of a `commanderXp` item), and for a drop item the
 * source of its rolls.
 */
export type UseItemOptions = { count?: number; target?: ItemTarget; random?: RandomSource };

/** The base after an item was used, and for a drop item what its rolls gave. */
export type ItemUse = { base: Base; opened: DropOpening | null };

type UnlockEffect = Extract<ItemEffect, { type: "unlock" }>;
type CommanderXpEffect = Extract<ItemEffect, { type: "commanderXp" }>;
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
 * queue, and ends it `count × seconds` sooner. A `commanderXp` item needs `target`, a commander the
 * base owns, and gives it `count × amount` experience, up to the cap of its stars. A drop item
 * needs `random` and rolls `count` times on its table, counting towards the table's guarantee one
 * by one.
 *
 * Throws `UNKNOWN_ITEM`, `INVALID_COUNT` unless count is a positive integer (1 for perks and
 * unlocks, at most `MAX_DROP_ROLLS` for drop items), `INSUFFICIENT_ITEMS`, `ALREADY_UNLOCKED` for
 * a cosmetic already usable or a commander already owned that has no `duplicateItems`, and
 * `INVALID_TARGET` for a speed-up without a running job to target, also when that job has ended, or
 * a `commanderXp` item without a commander the base owns, and `MAX_LEVEL_REACHED` when that
 * commander can gain nothing more.
 */
export function useItem(
    pack: ContentPack,
    base: Base,
    itemId: string,
    now: Date,
    { count = 1, target, random }: UseItemOptions = {}
): ItemUse {
    const item = getItem(pack, itemId);

    if (!isValidCount(count)) {
        throw CombatErrors.INVALID_COUNT();
    }
    const effect = item.effect;
    if ((effect.type === "perk" || effect.type === "unlock") && count > 1) {
        throw CombatErrors.INVALID_COUNT(`${effect.type} items are used one at a time`);
    }
    if (effect.type === "drop" && count > MAX_DROP_ROLLS) {
        throw CombatErrors.INVALID_COUNT(`at most ${MAX_DROP_ROLLS} drop items at once`);
    }

    const settled = settle(pack, base, now);
    const used = applyEffect(pack, settled, itemId, effect, now, { count, target, random });

    return {
        base: recordBaseFact(pack, used.base, {
            kind: "item.used",
            occurredAt: now,
            attributes: { itemId, count },
        }),
        opened: used.opened,
    };
}

/** Spends `count` of the item from a settled base and applies its effect `count` times. */
function applyEffect(
    pack: ContentPack,
    settled: Base,
    itemId: string,
    effect: ItemEffect,
    now: Date,
    { count, target, random }: { count: number; target?: ItemTarget; random?: RandomSource }
): ItemUse {
    if (effect.type === "unlock") {
        return fixed(unlock(pack, settled, itemId, effect, now));
    }
    const spent = { ...settled, items: deductItems(settled.items, { [itemId]: 1 }, count) };

    if (effect.type === "drop") {
        if (!random) {
            throw new Error("a drop item needs a random source");
        }
        const table = getDropTable(pack, effect.drop);
        return openDrop(pack, spent, table, {
            count,
            random,
            roller: { kind: "item", id: itemId },
        });
    }
    if (effect.type === "speedup") {
        return fixed(speedUp(pack, spent, effect, count, target, now));
    }
    if (effect.type === "commanderXp") {
        return fixed(trainCommander(pack, spent, effect, count, target));
    }
    if (effect.type === "perk") {
        return fixed(startPerk(pack, spent, itemId, effect, now));
    }
    if (effect.type === "vipPoints") {
        return fixed(awardVipPoints(pack, spent, effect.amount * count, now));
    }

    const amounts = mapValues(effect.amounts, (amount) => amount * count);
    return fixed(creditResources(pack, spent, amounts).base);
}

/** The use of an item whose effect is the same every time. */
function fixed(base: Base): ItemUse {
    return { base, opened: null };
}

/**
 * Spends the item and unlocks what it names. A commander the base owns already gives its
 * `duplicateItems` instead, if it has any. A retired commander works the same: the base has the
 * item already.
 */
function unlock(
    pack: ContentPack,
    settled: Base,
    itemId: string,
    { slot, id }: UnlockEffect,
    now: Date
): Base {
    const spendItem = (base: Base) => ({
        ...base,
        items: deductItems(base.items, { [itemId]: 1 }),
    });

    if (slot !== "commander") {
        return spendItem({ ...settled, profile: unlockCosmetic(pack, settled.profile, slot, id) });
    }
    const commander = getCommander(pack, id);
    if (commander.duplicateItems && ownsCommander(settled, id)) {
        const spent = spendItem(settled);
        return { ...spent, items: addItems(spent.items, commander.duplicateItems) };
    }

    return spendItem(unlockCommander(settled, commander, now));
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
    target: ItemTarget | undefined,
    now: Date
): Base {
    if (
        !target ||
        !("queue" in target) ||
        (effect.queue !== "any" && target.queue !== effect.queue)
    ) {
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

/** Gives the target commander `count × amount` experience, also when the pack has retired it. */
function trainCommander(
    pack: ContentPack,
    base: Base,
    effect: CommanderXpEffect,
    count: number,
    target: ItemTarget | undefined
): Base {
    if (!target || !("commanderId" in target)) {
        throw ItemErrors.INVALID_TARGET("needs a commander");
    }
    const found = ownedCommanders(pack, base).find(
        ({ commander }) => commander.id === target.commanderId
    );
    if (!found) {
        throw ItemErrors.INVALID_TARGET("the base has no such commander");
    }

    const { commander, owned } = found;
    return replaceCommander(base, gainCommanderXp(commander, owned, effect.amount * count));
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
