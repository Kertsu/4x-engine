import type { ProfileView } from "../profile/profile-view.js";

export type ColonyMarker = { id: string; x: number; y: number; profile: ProfileView };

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
    /** The colony whose march holds the node now, or null. */
    occupiedBy: string | null;
    /** When an emptied node refills; null while it holds something. */
    respawnsAt: string | null;
};

/** The map as a client sees it: the grid and every spawn, up or depleted, as of `asOf`. */
export type MapView = {
    asOf: string;
    width: number;
    height: number;
    colonySize: number;
    /** Every colony, by its anchor (top-left) tile, so players can pick one to attack. */
    colonies: Array<ColonyMarker>;
    spawns: Array<SpawnView>;
    nodes: Array<NodeView>;
};
