import type { SpawnPoint, SpawnReplayArrival } from "./spawn.js";

/**
 * Arrivals at spawns, shared by every base on the spawn's map. Written when a march is sent or a
 * rally starts, and never updated. Solo arrivals can be removed before landing; rally arrivals
 * stay for replay. Each world's map has its own: a spawn id names one spawn in every world.
 */
export type SpawnRepository = {
    addArrival(arrival: SpawnReplayArrival): Promise<void>;
    removeArrival(marchId: string): Promise<void>;
    /**
     * Deletes the arrivals at the spawn on its world's map before `before`, and their rallies and
     * joins; returns arrivals removed.
     */
    removeBefore(point: SpawnPoint, before: Date): Promise<number>;
    /** Arrivals at or before `upTo` at the given spawns, each on its world's map. */
    arrivals(upTo: Date, points: Array<SpawnPoint>): Promise<Array<SpawnReplayArrival>>;
    /** Arrivals at or before `upTo` at every spawn of one world's map. */
    worldArrivals(worldId: string, upTo: Date): Promise<Array<SpawnReplayArrival>>;
    /** Every spawn, on its world's map, that has an arrival row. */
    points(): Promise<Array<SpawnPoint>>;
};
