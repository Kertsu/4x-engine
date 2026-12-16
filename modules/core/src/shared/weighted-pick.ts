import type { RandomSource } from "../port/random-source.js";

/**
 * The index of one of `weights`, each picked for its share of their sum. Every whole number below
 * the sum stands for exactly one index, so nothing is biased when the roll is mapped.
 *
 * Takes `cumulative`, the running sums of the weights (`[3, 30, 100]` for `[3, 27, 70]`), so that
 * many picks need it worked out once.
 */
export function pickWeighted(cumulative: ReadonlyArray<number>, random: RandomSource): number {
    const total = cumulative.at(-1) ?? 0;
    const roll = random.below(total);
    if (!Number.isInteger(roll) || roll < 0 || roll >= total) {
        throw new Error(`a random source answered ${roll} for a number below ${total}`);
    }

    // The first index whose running sum is above the roll.
    let low = 0;
    let high = cumulative.length - 1;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (cumulative[middle] > roll) {
            high = middle;
        } else {
            low = middle + 1;
        }
    }

    return low;
}

/** The running sums of `weights`. */
export function cumulativeWeights(weights: ReadonlyArray<number>): Array<number> {
    let sum = 0;

    return weights.map((weight) => (sum += weight));
}
