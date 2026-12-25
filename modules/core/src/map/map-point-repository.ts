import type { MapPoint } from "../arrival/arrival.js";
import type { MapPointState } from "./map-point.js";

/**
 * The state of the points of every world's map, one row each once something has changed it. It is
 * changed only under the point's lock (see ArrivalRepository.lockPoints), by the arrival there.
 */
export type MapPointRepository = {
    /** Null while nothing has changed the point. */
    find(point: MapPoint): Promise<MapPointState | null>;
    save(point: MapPoint, state: MapPointState): Promise<void>;
    /**
     * When each point of the world's map that is gone at `at` is back, by its id: of all of them,
     * or of those among `pointIds`.
     */
    findGone(
        worldId: string,
        at: Date,
        pointIds?: ReadonlyArray<string>
    ): Promise<ReadonlyMap<string, Date>>;
};
