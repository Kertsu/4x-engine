import type { NodeArrival } from "./node.js";

/**
 * Arrivals at resource nodes, shared by every colony. Written once when a march is sent; the only
 * change is `recalledAt`, set when the march is recalled while it gathers. Removed when the
 * march is recalled before it arrives, or by pruning (see PruneService).
 */
export type NodeRepository = {
    addArrival(arrival: NodeArrival): Promise<void>;
    removeArrival(marchId: string): Promise<void>;
    recall(marchId: string, at: Date): Promise<void>;
    /** Deletes the node's arrivals before `before`; returns how many. */
    removeBefore(nodeId: string, before: Date): Promise<number>;
    /** Arrivals at or before `upTo`, at the given nodes, or at every node if omitted. */
    arrivals(upTo: Date, nodeIds?: Array<string>): Promise<Array<NodeArrival>>;
    /** The earliest arrival of any node, or null if there are none. */
    earliest(): Promise<Date | null>;
};
