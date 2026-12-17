import type { NodeArrival, NodePoint } from "./node.js";

/**
 * Arrivals at resource nodes, shared by every base on the node's map. Written once when a march is
 * sent; the only change is `recalledAt`, set when the march is recalled while it gathers. Removed
 * when the march is recalled before it arrives, or by pruning (see PruneService). Each world's map
 * has its own: a node id names one node in every world.
 */
export type NodeRepository = {
    addArrival(arrival: NodeArrival): Promise<void>;
    removeArrival(marchId: string): Promise<void>;
    recall(marchId: string, at: Date): Promise<void>;
    /** Deletes the arrivals at the node on its world's map before `before`; returns how many. */
    removeBefore(point: NodePoint, before: Date): Promise<number>;
    /** Arrivals at or before `upTo` at the given nodes, each on its world's map. */
    arrivals(upTo: Date, points: Array<NodePoint>): Promise<Array<NodeArrival>>;
    /** Arrivals at or before `upTo` at every node of one world's map. */
    worldArrivals(worldId: string, upTo: Date): Promise<Array<NodeArrival>>;
    /** Every node, on its world's map, that has an arrival row. */
    points(): Promise<Array<NodePoint>>;
    /** The earliest arrival at any node of any map, or null if there are none. */
    earliest(): Promise<Date | null>;
};
