import type { RandomSource } from "@4x-engine/core";

/** A random source that answers `values` in turn, and counts how often it was asked. */
export type FixedRandom = RandomSource & { readonly asked: number };

/**
 * Answers `values` in turn. Fails when it runs out, so a roll a test didn't expect fails the
 * request, and when a value isn't below the limit asked for.
 */
export function fixedRandom(values: ReadonlyArray<number>): FixedRandom {
    let asked = 0;

    return {
        get asked() {
            return asked;
        },
        below(limit) {
            if (asked >= values.length) {
                throw new Error("the fixed random source has run out");
            }
            const value = values[asked];
            if (value >= limit) {
                throw new Error(`the fixed random source has ${value}, not below ${limit}`);
            }
            asked += 1;
            return value;
        },
    };
}
