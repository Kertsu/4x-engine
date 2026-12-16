import type { ContentPack, DropTable } from "../content/content-pack.js";
import type { RandomSource } from "../port/random-source.js";
import { addAmounts, type Amounts } from "../shared/amounts.js";
import { cumulativeWeights, pickWeighted } from "../shared/weighted-pick.js";
import { DropErrors } from "./drop-errors.js";

/**
 * The most rolls one use of a drop item makes. Each roll is quick, and the answer lists each entry
 * once however often it came up, so this bounds the time a request takes, not its size.
 */
export const MAX_DROP_ROLLS = 10_000;

/** Decimals of a chance in percent, as players see it. */
export const CHANCE_DECIMALS = 4;

const PERCENT_SCALE = 10n ** BigInt(2 + CHANCE_DECIMALS);

export type DropReward = { resources: Amounts; items: Amounts };

/** What `count` rolls on a table came up with. */
export type DropRoll = {
    drop: string;
    /** How often each entry came up, in the table's order. Entries that never came up are left out. */
    entries: Array<{ entryId: string; times: number }>;
    /** What the rolls give together, before it is credited. */
    reward: DropReward;
};

/** One entry of a table and its chance per roll, in percent. */
export type DropChance = { entryId: string; reward: DropReward; chance: number };

/** Throws `UNKNOWN_DROP` for a table the pack doesn't have. */
export function getDropTable(pack: ContentPack, dropId: string): DropTable {
    const table = pack.drops.find((candidate) => candidate.id === dropId);

    if (!table) {
        throw DropErrors.UNKNOWN_DROP(`unknown drop table "${dropId}"`);
    }

    return table;
}

/**
 * Rolls `count` times on `table`, each roll on its own, with `random`. `count` is a whole number
 * from 1 to `MAX_DROP_ROLLS`; the caller checks it.
 */
export function rollDrop(table: DropTable, count: number, random: RandomSource): DropRoll {
    const cumulative = cumulativeWeights(table.entries.map((entry) => entry.weight));
    const times = Array.from(table.entries, () => 0);
    for (let roll = 0; roll < count; roll++) {
        times[pickWeighted(cumulative, random)] += 1;
    }

    const entries: DropRoll["entries"] = [];
    let reward: DropReward = { resources: {}, items: {} };
    table.entries.forEach((entry, index) => {
        if (times[index] > 0) {
            entries.push({ entryId: entry.id, times: times[index] });
            reward = {
                resources: addAmounts(reward.resources, entry.reward.resources, times[index]),
                items: addAmounts(reward.items, entry.reward.items, times[index]),
            };
        }
    });

    return { drop: table.id, entries, reward };
}

/**
 * The chances of a table that players may see.
 *
 * Throws `UNKNOWN_DROP` for a table the pack doesn't have, and `ODDS_HIDDEN` for one that hides
 * its chances.
 */
export function shownChances(pack: ContentPack, dropId: string): Array<DropChance> {
    const table = getDropTable(pack, dropId);

    if (!table.showOdds) {
        throw DropErrors.ODDS_HIDDEN(`drop table "${dropId}" hides its chances`);
    }

    return dropChances(table);
}

/** Each entry's chance per roll, from the same weights that are rolled. */
export function dropChances(table: DropTable): Array<DropChance> {
    const total = totalWeight(table);

    return table.entries.map((entry) => ({
        entryId: entry.id,
        reward: entry.reward,
        chance: chancePercent(entry.weight, total),
    }));
}

export function totalWeight(table: DropTable): number {
    return table.entries.reduce((sum, entry) => sum + entry.weight, 0);
}

/**
 * `weight` out of `total` in percent, rounded half up to `CHANCE_DECIMALS` decimals. Worked out
 * on whole numbers, so a weight in the trillions rounds as exactly as a small one.
 */
export function chancePercent(weight: number, total: number): number {
    const doubled = 2n * BigInt(weight) * PERCENT_SCALE;
    const rounded = (doubled + BigInt(total)) / (2n * BigInt(total));

    return Number(rounded) / 10 ** CHANCE_DECIMALS;
}
