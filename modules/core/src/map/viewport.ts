import type { MapDef } from "../content/content-pack.js";
import { MapErrors } from "./map-errors.js";
import type { Tile } from "./tile.js";

/**
 * A rectangle of tiles: every tile with `x ≤ tile.x < x + width` and `y ≤ tile.y < y + height`.
 * Tiles count from 0, like the map's, so the right and bottom edges are outside.
 */
export type Viewport = { x: number; y: number; width: number; height: number };

/** The anchors (top-left tiles) of the bases whose footprint has a tile in a viewport. */
export type AnchorRange = { minX: number; maxX: number; minY: number; maxY: number };

/**
 * Requires a viewport a client may ask for: `x` and `y` whole numbers from 0, `width` and `height`
 * whole numbers from 1, all of them safe integers. Throws `INVALID_VIEWPORT` otherwise.
 */
export function requireValidViewport({ x, y, width, height }: Viewport): void {
    if (!isCount(x, 0) || !isCount(y, 0) || !isCount(width, 1) || !isCount(height, 1)) {
        throw MapErrors.INVALID_VIEWPORT(
            "x and y must be whole numbers from 0, width and height whole numbers from 1"
        );
    }
}

function isCount(value: number, least: number): boolean {
    return Number.isSafeInteger(value) && value >= least;
}

/** The whole map as a viewport. */
export function wholeMap(map: Pick<MapDef, "width" | "height">): Viewport {
    return { x: 0, y: 0, width: map.width, height: map.height };
}

/**
 * The part of `viewport` that lies on the map. It is empty (zero width or height) when the
 * viewport lies wholly past the right or bottom edge.
 */
export function clampViewport(map: Pick<MapDef, "width" | "height">, viewport: Viewport): Viewport {
    const x = Math.min(viewport.x, map.width);
    const y = Math.min(viewport.y, map.height);

    return {
        x,
        y,
        width: Math.min(viewport.x + viewport.width, map.width) - x,
        height: Math.min(viewport.y + viewport.height, map.height) - y,
    };
}

/** How many tiles a clamped viewport covers. */
export function areaOf({ width, height }: Viewport): number {
    return width * height;
}

/**
 * Requires a clamped viewport of at most the pack's `maxViewportArea` tiles, when it sets one.
 * Throws `VIEWPORT_TOO_LARGE` otherwise.
 */
export function requireViewportArea(map: Pick<MapDef, "maxViewportArea">, clamped: Viewport): void {
    const area = areaOf(clamped);

    if (map.maxViewportArea !== undefined && area > map.maxViewportArea) {
        throw MapErrors.VIEWPORT_TOO_LARGE(
            `${area} tiles asked for, at most ${map.maxViewportArea} allowed`
        );
    }
}

/** Whether a tile, such as a spawn's or a node's, is inside the viewport. */
export function isInViewport(tile: Tile, viewport: Viewport): boolean {
    return (
        tile.x >= viewport.x &&
        tile.x < viewport.x + viewport.width &&
        tile.y >= viewport.y &&
        tile.y < viewport.y + viewport.height
    );
}

/**
 * The anchors of the bases with any tile of their `baseSize × baseSize` footprint in the viewport,
 * so also those that start left of or above it, or null for an empty viewport.
 */
export function anchorsOverlapping(
    map: Pick<MapDef, "baseSize">,
    viewport: Viewport
): AnchorRange | null {
    if (viewport.width <= 0 || viewport.height <= 0) {
        return null;
    }

    return {
        minX: viewport.x - map.baseSize + 1,
        maxX: viewport.x + viewport.width - 1,
        minY: viewport.y - map.baseSize + 1,
        maxY: viewport.y + viewport.height - 1,
    };
}
