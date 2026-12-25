/**
 * A place in a ranking's order, between two entries: most points first, then whoever reached them
 * first, then the lower id. It names what the order goes by, not a rank: ranks move while others
 * gain points, but an entry that stays the same never changes sides.
 *
 * `points` is text where a number has no room for every digit. `reachedAt` is null for points from
 * before that time was kept, which come last among equal points.
 */
export type RankingPlace<Points = number> = { id: string; points: Points; reachedAt: Date | null };
