import { MapErrors, RetryWork, type BaseRepository, type Tile } from "@4x-engine/core";

/**
 * Blocks asked about in the first lookup of each part of the candidates. Each next lookup asks
 * about twice as many as the one before, up to MAX_BLOCK_LOOKUP, so a map with room is answered by
 * one small query, and one whose band is full by a few, which read each taken block of the band
 * once and then a few inside.
 */
export const FIRST_BLOCK_LOOKUP = 16;
export const MAX_BLOCK_LOOKUP = 1024;

/** The blocks of each part in lookups of growing size, read lazily. */
function* lookups(parts: Iterable<Iterable<Tile>>): Generator<Array<Tile>, void, undefined> {
    for (const part of parts) {
        let size = FIRST_BLOCK_LOOKUP;
        let lookup: Array<Tile> = [];
        for (const candidate of part) {
            lookup.push(candidate);
            if (lookup.length === size) {
                yield lookup;
                lookup = [];
                size = Math.min(size * 2, MAX_BLOCK_LOOKUP);
            }
        }
        if (lookup.length > 0) {
            yield lookup;
        }
    }
}

/**
 * Claims for this transaction the first of `candidates` (block anchors on the map of
 * `mapWorldId`, in the order to try them, in one or more parts, such as `foundingBlocks` gives
 * them; random teleport passes one part, the whole map's `candidateBlocks`) that no base holds and
 * no other work in progress has claimed, and returns it: its lock is held until the transaction
 * ends, so work that adds or moves a base onto it, running at the same time, takes another block.
 * Asks the database about a few candidates at a time, so what it reads grows with the taken
 * blocks it passes, not with the bases of the map.
 *
 * Throws `MAP_FULL` when no candidate is free. When the only free ones are claimed by work in
 * progress, waits until one of them is no longer claimed, then throws `RetryWork`, so the unit of
 * work runs again and sees whether that work took it.
 */
export async function claimBlock(
    bases: BaseRepository,
    mapWorldId: string,
    candidates: Iterable<Iterable<Tile>>
): Promise<Tile> {
    let claimedElsewhere: Tile | null = null;
    let holdsTakenBlock = false;

    for (const lookup of lookups(candidates)) {
        for (const block of await bases.freeBlocks(mapWorldId, lookup)) {
            if (!(await bases.tryLockBlock(mapWorldId, block))) {
                claimedElsewhere ??= block;
                continue;
            }
            // Work that held this lock may have committed a base on it after the lookup.
            if ((await bases.freeBlocks(mapWorldId, [block])).length === 1) {
                return block;
            }
            holdsTakenBlock = true;
        }
    }

    if (!claimedElsewhere) {
        throw MapErrors.MAP_FULL();
    }
    // Waiting while holding the lock of a block could close a circle with work that waits for
    // that one; a fresh transaction holds none, and sees what was committed meanwhile.
    if (!holdsTakenBlock) {
        await bases.lockBlock(mapWorldId, claimedElsewhere);
    }
    throw new RetryWork();
}
