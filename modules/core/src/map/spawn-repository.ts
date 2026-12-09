import type { SpawnArrival } from "./spawn.js";

/**
 * Arrivals at spawns, shared by every colony. Written once when a march is sent, never updated,
 * and removed when the march is recalled before it arrives, or by pruning (see PruneArrivals).
 */
export type SpawnRepository = {
    addArrival(arrival: SpawnArrival): Promise<void>;
    removeArrival(marchId: string): Promise<void>;
    /** Deletes the spawn's arrivals before `before`; returns how many. */
    removeBefore(spawnId: string, before: Date): Promise<number>;
    /** Arrivals at or before `upTo`, at the given spawns, or at every spawn if omitted. */
    arrivals(upTo: Date, spawnIds?: string[]): Promise<SpawnArrival[]>;
};
