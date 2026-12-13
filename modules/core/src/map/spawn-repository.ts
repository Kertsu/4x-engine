import type { SpawnReplayArrival } from "./spawn.js";

/**
 * Arrivals at spawns, shared by every colony. Written when a march is sent or a rally starts,
 * and never updated. Solo arrivals can be removed before landing; rally arrivals stay for replay.
 */
export type SpawnRepository = {
    addArrival(arrival: SpawnReplayArrival): Promise<void>;
    removeArrival(marchId: string): Promise<void>;
    /** Deletes the spawn's arrivals before `before` and their rallies and joins; returns arrivals removed. */
    removeBefore(spawnId: string, before: Date): Promise<number>;
    /** Arrivals at or before `upTo`, at the given spawns, or at every spawn if omitted. */
    arrivals(upTo: Date, spawnIds?: Array<string>): Promise<Array<SpawnReplayArrival>>;
};
