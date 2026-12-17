import type { RandomSource } from "../src/index.js";

/** A random source that answers `values` in turn, and counts how often it was asked. */
export type FixedRandom = RandomSource & { readonly asked: number };

/**
 * Answers `values` in turn. Fails when it runs out, so a test sees every roll it didn't expect,
 * and when a value isn't below the limit asked for, so a test can't hide a wrong limit.
 */
export function fixedRandom(values: Iterable<number>): FixedRandom {
    const next = values[Symbol.iterator]();
    let asked = 0;

    return {
        get asked() {
            return asked;
        },
        below(limit) {
            const { value, done } = next.next();
            if (done) {
                throw new Error("the fixed random source has run out");
            }
            if (value >= limit) {
                throw new Error(`the fixed random source has ${value}, not below ${limit}`);
            }
            asked += 1;
            return value;
        },
    };
}

/** Every whole number below `limit` once, in order: each outcome of one roll exactly once. */
export function everyValueBelow(limit: number): Array<number> {
    return Array.from({ length: limit }, (_, value) => value);
}
