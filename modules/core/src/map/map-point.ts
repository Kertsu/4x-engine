import type { NodeHolder } from "../gather/node.js";

/**
 * What the map keeps of a point that something has changed: a spawn that was attacked, or a node
 * that a march took. A point nothing has changed yet has none, and is as the pack describes it.
 */
export type MapPointState = {
    /** The moment it is saved up to: the last arrival or recall that changed it. */
    asOf: Date;
    /** When it is back, once it was emptied. Null, or a time that has passed: it is there. */
    backAt: Date | null;
    /**
     * What is left in a node, not counting what its holder has gathered so far. Null for one that is
     * full, as the pack says, once it is there; and for a spawn.
     */
    left: number | null;
    /** The march on a node; null for none, and for a spawn. */
    holder: NodeHolder | null;
};

/** Whether the point is there at `at`. It comes back exactly at `backAt`; nothing ticks. */
export function isThere(state: Pick<MapPointState, "backAt"> | null, at: Date): boolean {
    return !state?.backAt || state.backAt <= at;
}
