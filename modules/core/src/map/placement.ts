import type { ContentPack } from "../content/content-pack.js";
import { MapErrors } from "./map-errors.js";
import type { Tile } from "./tile.js";

/** Blocks this close to the map's edge (in blocks) form the band new bases are placed in. */
export const EDGE_BAND = 2;

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** Told apart from the start's hash, so a sequence's step doesn't follow from its start. */
const STEP_SALT = "/step";

/** FNV-1a: a small, stable string hash, so a seed always maps to the same sequence. */
function hash(text: string): number {
    let result = FNV_OFFSET_BASIS;

    for (let index = 0; index < text.length; index++) {
        result = Math.imul(result ^ text.charCodeAt(index), FNV_PRIME);
    }

    return result >>> 0;
}

function greatestCommonDivisor(left: number, right: number): number {
    return right === 0 ? left : greatestCommonDivisor(right, left % right);
}

/**
 * The part of a map a sequence of blocks covers: `edge` is the band of the outer EDGE_BAND rings
 * of blocks, `inner` the blocks inside it, and `whole` both.
 */
export type BlockArea = "edge" | "inner" | "whole";

/** The blocks of an area, in row-major order: how many there are, and the one at each index. */
type AreaLayout = { count: number; blockAt: (index: number) => { column: number; row: number } };

function areaLayout(map: ContentPack["map"], area: BlockArea): AreaLayout {
    const columns = Math.floor(map.width / map.baseSize);
    const rows = Math.floor(map.height / map.baseSize);
    const innerColumns = Math.max(0, columns - 2 * EDGE_BAND);
    const innerRows = Math.max(0, rows - 2 * EDGE_BAND);
    const whole: AreaLayout = {
        count: columns * rows,
        blockAt: (index) => ({ column: index % columns, row: Math.floor(index / columns) }),
    };

    // A map too small for an inside is all band.
    if (innerColumns === 0 || innerRows === 0) {
        return area === "inner" ? { count: 0, blockAt: whole.blockAt } : whole;
    }
    if (area === "whole") {
        return whole;
    }
    if (area === "inner") {
        return {
            count: innerColumns * innerRows,
            blockAt: (index) => ({
                column: EDGE_BAND + (index % innerColumns),
                row: EDGE_BAND + Math.floor(index / innerColumns),
            }),
        };
    }

    // The band row by row: EDGE_BAND whole rows, then EDGE_BAND blocks at each side of every row
    // beside the inside, then EDGE_BAND whole rows.
    const top = EDGE_BAND * columns;
    const sides = innerRows * 2 * EDGE_BAND;
    return {
        count: top + sides + EDGE_BAND * columns,
        blockAt: (index) => {
            if (index < top) {
                return whole.blockAt(index);
            }
            if (index < top + sides) {
                const offset = (index - top) % (2 * EDGE_BAND);
                return {
                    column: offset < EDGE_BAND ? offset : columns - 2 * EDGE_BAND + offset,
                    row: EDGE_BAND + Math.floor((index - top) / (2 * EDGE_BAND)),
                };
            }
            const bottom = index - top - sides;
            return {
                column: bottom % columns,
                row: rows - EDGE_BAND + Math.floor(bottom / columns),
            };
        },
    };
}

/**
 * The blocks of `area` on a map laid out like `map`, as their anchor (top-left) tiles, each one
 * once, in an order that `seed` picks: a hash of the seed picks the start block, and another hash
 * a step whose multiples reach every block, so the sequence goes start, start + step,
 * start + 2 × step, … in the area's row-major order, wrapping around. Two seeds rarely share
 * their start and step, so bases placed at once spread over the area instead of queueing for one
 * block. Lazy: it costs nothing for the blocks not asked for. The same seed and map always give
 * the same sequence, and no state is stored.
 *
 * Founding (see foundingBlocks) and random teleport use it; they skip the blocks that are taken.
 */
export function* candidateBlocks(
    map: ContentPack["map"],
    area: BlockArea,
    seed: string
): Generator<Tile, void, undefined> {
    const { count, blockAt } = areaLayout(map, area);
    if (count === 0) {
        return;
    }

    let step = count === 1 ? 1 : 1 + (hash(seed + STEP_SALT) % (count - 1));
    while (greatestCommonDivisor(step, count) !== 1) {
        step = (step % (count - 1)) + 1;
    }

    let index = hash(seed) % count;
    for (let visited = 0; visited < count; visited++) {
        const { column, row } = blockAt(index);
        yield { x: column * map.baseSize, y: row * map.baseSize };
        index = (index + step) % count;
    }
}

/** The anchors of the blocks that a spawn or node of the pack's map stands on. */
const packBlocksByMap = new WeakMap<ContentPack["map"], ReadonlySet<string>>();

function packBlocks(map: ContentPack["map"]): ReadonlySet<string> {
    let blocks = packBlocksByMap.get(map);
    if (!blocks) {
        blocks = new Set([...map.spawns, ...map.nodes].map((point) => blockKey(map, point)));
        packBlocksByMap.set(map, blocks);
    }

    return blocks;
}

/** The block a tile lies in, as a key of its anchor. */
function blockKey(map: ContentPack["map"], tile: Tile): string {
    const anchor = (value: number) => Math.floor(value / map.baseSize) * map.baseSize;
    return `${anchor(tile.x)},${anchor(tile.y)}`;
}

/** `blocks` without those that a spawn or node tile of the pack's map lies in. */
export function* withoutPointBlocks(
    pack: ContentPack,
    blocks: Iterable<Tile>
): Generator<Tile, void, undefined> {
    const taken = packBlocks(pack.map);

    for (const block of blocks) {
        if (!taken.has(blockKey(pack.map, block))) {
            yield block;
        }
    }
}

/**
 * The blocks a new base may take, in the order it tries them, as their anchor (top-left) tiles,
 * in two parts: every block of the edge band, then every block inside it, each in the order
 * `candidateBlocks` gives for the base's id, leaving out the blocks that hold a spawn or node
 * tile. The map is cut into blocks of baseSize × baseSize tiles, aligned to multiples of
 * baseSize, and a base fills one block, so bases never partly overlap. A strip at the right or
 * bottom edge narrower than a block holds no base. A base takes the first of them that no base
 * of its map holds.
 */
export function foundingBlocks(pack: ContentPack, baseId: string): Array<Iterable<Tile>> {
    return (["edge", "inner"] as const).map((area) =>
        withoutPointBlocks(pack, candidateBlocks(pack.map, area, baseId))
    );
}

/**
 * Where a new base goes, as its anchor (top-left) tile: the first of its foundingBlocks that no
 * anchor in `occupied` holds. Deterministic: the same id and the same map give the same tile.
 * Reads every block it passes, so it suits maps held in memory; the founding service asks the
 * database about a few blocks at a time instead.
 *
 * Throws `MAP_FULL` when no block is free.
 */
export function placeBase(pack: ContentPack, baseId: string, occupied: Array<Tile>): Tile {
    const taken = new Set(occupied.map((tile) => blockKey(pack.map, tile)));

    for (const part of foundingBlocks(pack, baseId)) {
        for (const block of part) {
            if (!taken.has(blockKey(pack.map, block))) {
                return block;
            }
        }
    }

    throw MapErrors.MAP_FULL();
}
