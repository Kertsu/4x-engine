import type { ProfileView } from "../profile/profile-view.js";

/**
 * A base on the map. `homeWorldId` is the world it belongs to: another than the map's while it
 * visits.
 */
export type BaseMarker = {
    id: string;
    homeWorldId: string;
    x: number;
    y: number;
    profile: ProfileView;
};

export type SpawnView = {
    id: string;
    encounterId: string;
    level: number;
    rallyOnly?: true;
    x: number;
    y: number;
    up: boolean;
    /** When a depleted spawn comes back; null while it is up. */
    respawnsAt: string | null;
};

export type NodeView = {
    id: string;
    resource: string;
    x: number;
    y: number;
    /** What the pool holds, not counting what a gathering march has collected so far. */
    left: number;
    /** The base whose march holds the node now, or null. */
    occupiedBy: string | null;
    /** When an emptied node refills; null while it holds something. */
    respawnsAt: string | null;
};

/**
 * One world's map as a client sees it: the grid and every spawn, up or depleted, as of `asOf`.
 */
export type MapView = {
    worldId: string;
    asOf: string;
    width: number;
    height: number;
    baseSize: number;
    /** Every base on this map, by its anchor (top-left) tile, so players can pick one to attack. */
    bases: Array<BaseMarker>;
    spawns: Array<SpawnView>;
    nodes: Array<NodeView>;
};
