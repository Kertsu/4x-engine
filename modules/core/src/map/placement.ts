import type { ContentPack } from "../content/content-pack.js";
import { defineErrors } from "../shared/domain-error.js";
import type { Tile } from "./tile.js";

export const MapErrors = defineErrors({ MAP_FULL: "conflict" });

/** Blocks this close to the map's edge (in blocks) form the band new colonies are placed in. */
export const EDGE_BAND = 2;

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** FNV-1a: a small, stable string hash, so a colony id always maps to the same start tile. */
function hash(text: string): number {
    let result = FNV_OFFSET_BASIS;

    for (let index = 0; index < text.length; index++) {
        result = Math.imul(result ^ text.charCodeAt(index), FNV_PRIME);
    }

    return result >>> 0;
}

/**
 * Where a new colony goes, as its anchor (top-left) tile. The map is cut into blocks of
 * colonySize × colonySize tiles, aligned to multiples of colonySize, and a colony fills one block,
 * so colonies never partly overlap. A strip at the right or bottom edge narrower than a block
 * holds no colony. The id's hash picks a start block in the edge band (the outer EDGE_BAND rings
 * of blocks, row-major); from there the colony takes the next free block along the band, then, if
 * the band is full, the first free inner block in row-major order. Blocks holding a spawn or node
 * tile or an `occupied` anchor are skipped. Deterministic: the same id and the same map give the
 * same tile.
 *
 * Throws `MAP_FULL` when no block is free.
 */
export function placeColony(pack: ContentPack, colonyId: string, occupied: Array<Tile>): Tile {
    const { width, height, colonySize, spawns, nodes } = pack.map;

    const blockKeyOf = (tile: Tile) =>
        `${Math.floor(tile.x / colonySize) * colonySize},${Math.floor(tile.y / colonySize) * colonySize}`;
    const takenBlocks = new Set([...spawns, ...nodes, ...occupied].map(blockKeyOf));

    const columns = Math.floor(width / colonySize);
    const rows = Math.floor(height / colonySize);
    const edgeBlocks: Array<Tile> = [];
    const innerBlocks: Array<Tile> = [];

    for (let blockY = 0; blockY < rows; blockY++) {
        for (let blockX = 0; blockX < columns; blockX++) {
            const ringsFromEdge = Math.min(blockX, blockY, columns - 1 - blockX, rows - 1 - blockY);
            const block = { x: blockX * colonySize, y: blockY * colonySize };

            (ringsFromEdge < EDGE_BAND ? edgeBlocks : innerBlocks).push(block);
        }
    }

    const start = hash(colonyId) % edgeBlocks.length;
    const candidates = [...edgeBlocks.slice(start), ...edgeBlocks.slice(0, start), ...innerBlocks];
    const tile = candidates.find((block) => !takenBlocks.has(`${block.x},${block.y}`));

    if (!tile) {
        throw MapErrors.MAP_FULL();
    }

    return tile;
}
