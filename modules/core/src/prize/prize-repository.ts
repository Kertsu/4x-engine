import type { Prize } from "./prize.js";

/** Where a page of a base's prizes starts: after this prize, newest first. */
export type PrizeCursor = { createdAt: Date; id: string };

/**
 * Prizes waiting to be collected. They are added without their base's lock, so a freeze never
 * waits for a player; a claim locks the base, and marks them claimed in its transaction.
 */
export type PrizeRepository = {
    /** Adds prizes; one the base already has for that kind and source is left as it was. */
    insert(prizes: Array<Prize>): Promise<void>;
    /**
     * The base's prize, claimed or not, or null. `lock` holds its row until the transaction ends,
     * so it isn't deleted meanwhile; one that is deleted while this waits is null.
     */
    find(baseId: string, prizeId: string, lock?: boolean): Promise<Prize | null>;
    /**
     * Up to `limit` of the base's prizes that can be claimed at `now`, newest first, after
     * `after`. `lock` holds their rows, as for find.
     */
    listClaimable(
        baseId: string,
        now: Date,
        page: { limit: number; after?: PrizeCursor; lock?: boolean }
    ): Promise<Array<Prize>>;
    /** How many prizes the base can claim at `now`. */
    countClaimable(baseId: string, now: Date): Promise<number>;
    /**
     * Marks the prizes claimed at `at`. Returns how many were still unclaimed: fewer means another
     * claim got there first.
     */
    markClaimed(prizeIds: Array<string>, at: Date): Promise<number>;
    /**
     * Deletes up to `limit` prizes claimed or expired before `before`, never one that waits without
     * an end, and none that a claim holds: those go in a later call. Returns how many.
     */
    prune(before: Date, limit: number): Promise<number>;
};
