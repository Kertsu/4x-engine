import type { ContentPack } from "../content/content-pack.js";

export type Tile = { x: number; y: number };

/** Travel never takes less than this, however close the target. */
const MIN_TRAVEL_SECONDS = 1;

export function distance(from: Tile, to: Tile): number {
    return Math.hypot(from.x - to.x, from.y - to.y);
}

/** One-way travel: straight-line distance × the pack's seconds per tile, rounded up, at least 1 s. */
export function travelSeconds(pack: ContentPack, from: Tile, to: Tile): number {
    return travelSecondsAtRate(from, to, pack.map.secondsPerTile);
}

/** One-way travel at a rate in seconds per tile, rounded up to whole seconds (at least 1). */
export function travelSecondsAtRate(from: Tile, to: Tile, secondsPerTile: number): number {
    return Math.max(MIN_TRAVEL_SECONDS, Math.ceil(distance(from, to) * secondsPerTile));
}

/** The centre of a colony anchored (top-left) at `position`; distances are measured from it. */
export function colonyCentre(pack: ContentPack, position: Tile): Tile {
    const half = (pack.map.colonySize - 1) / 2;

    return { x: position.x + half, y: position.y + half };
}
