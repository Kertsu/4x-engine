import type { MapPoint } from "../arrival/arrival.js";
import type { MapPointState } from "./map-point.js";

/** What anyone may see of a point on the map. */
export type ShownMapPoint = Pick<MapPointState, "backAt" | "left"> & {
    /** The base whose march holds the node, if any. */
    holderBaseId: string | null;
};

/**
 * The state of the points of every world's map, one row each once something has changed it. It is
 * changed only under the point's lock (see ArrivalRepository.lockPoints), and that of the holder's
 * base when its march takes or leaves a node: by the arrival there, or by a recall from a node.
 */
export type MapPointRepository = {
    /** Null while nothing has changed the point. */
    find(point: MapPoint): Promise<MapPointState | null>;
    save(point: MapPoint, state: MapPointState): Promise<void>;
    /** The nodes that marches of these bases hold: all of them, or only the one of `marchId`. */
    heldBy(baseIds: ReadonlyArray<string>, marchId?: string): Promise<Array<MapPoint>>;
    /**
     * The points of the world's map that aren't as the pack describes them at `at`, by their ids:
     * those that are gone, and nodes that a march holds or left partly full. Of all, or of those
     * among `pointIds`.
     */
    findChanged(
        worldId: string,
        at: Date,
        pointIds?: ReadonlyArray<string>
    ): Promise<ReadonlyMap<string, ShownMapPoint>>;
};
