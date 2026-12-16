/**
 * The most a random source may be asked to choose from. Node's `crypto.randomInt` takes no more
 * than this, and it is far below the largest safe integer.
 */
export const MAX_RANDOM_LIMIT = 2 ** 48 - 1;

/**
 * Where luck comes from. Anything random is rolled once with it and the result saved, never
 * worked out from anything a client could see or repeat. Production uses a cryptographically
 * secure source; tests pass one that answers what they need.
 */
export type RandomSource = {
    /**
     * A whole number from 0 up to, not including, `limit`, each equally likely. `limit` is a whole
     * number from 1 to `MAX_RANDOM_LIMIT`.
     */
    below(limit: number): number;
};
