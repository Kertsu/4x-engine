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
 * Rolls `count` times on `table`, each roll on its own, with `random`, counting towards its
 * guarantee from 0. `count` is a whole number from 1 to `MAX_DROP_ROLLS`; the caller checks it.
 */
export function rollDrop(table: DropTable, count: number, random: RandomSource): DropRoll {
    return rollCounting(table, count, random, 0).rolled;
}

/**
 * Rolls `count` times on `table` like rollDrop, counting the rolls of its guarantee one by one
 * from `misses`, the rolls in a row that gave none of its entries so far. A roll after
 * `within - 1` of them picks among those entries only, by their own weights; a roll that gives one
 * starts the count again. Answers the count after the last roll, 0 for a table without a
 * guarantee.
 */
export function rollCounting(
    table: DropTable,
    count: number,
    random: RandomSource,
    misses: number
): { rolled: DropRoll; misses: number } {
    const cumulative = cumulativeWeights(table.entries.map((entry) => entry.weight));
    const guarantee = guaranteedPick(table);
    const times = Array.from(table.entries, () => 0);
    let counted = guarantee ? misses : 0;
    for (let roll = 0; roll < count; roll++) {
        if (!guarantee) {
            times[pickWeighted(cumulative, random)] += 1;
            continue;
        }

        const index =
            counted >= guarantee.within - 1
                ? guarantee.indexes[pickWeighted(guarantee.cumulative, random)]
                : pickWeighted(cumulative, random);
        times[index] += 1;
        counted = guarantee.named[index] ? 0 : counted + 1;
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

    return { rolled: { drop: table.id, entries, reward }, misses: counted };
}

/**
 * What a guaranteed roll picks from: the indexes of the entries the guarantee names, in the
 * table's order, and the running sums of their own weights, so that it rolls below their sum and
 * nothing is biased. `named` says for each entry of the table whether the guarantee names it.
 */
function guaranteedPick(table: DropTable) {
    if (!table.guarantee) {
        return null;
    }

    const names = new Set(table.guarantee.entries);
    const named = table.entries.map((entry) => names.has(entry.id));
    const indexes = table.entries.flatMap((_, index) => (named[index] ? [index] : []));

    return {
        within: table.guarantee.within,
        named,
        indexes,
        cumulative: cumulativeWeights(indexes.map((index) => table.entries[index].weight)),
    };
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
