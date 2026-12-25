/**
 * What the map keeps of a point that something has changed, such as a spawn that was attacked. A
 * point nothing has changed yet has none, and is as the pack describes it.
 */
export type MapPointState = {
    /** The moment it is saved up to: the last arrival that changed it. */
    asOf: Date;
    /** When it is back, once it was emptied. Null, or a time that has passed: it is there. */
    backAt: Date | null;
};

/** Whether the point is there at `at`. It comes back exactly at `backAt`; nothing ticks. */
export function isThere(state: Pick<MapPointState, "backAt"> | null, at: Date): boolean {
    return !state?.backAt || state.backAt <= at;
}
