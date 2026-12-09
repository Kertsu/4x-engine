import { resolveCombat, type Army, type CombatModifier, type CombatResult } from "./combat.js";
import type { ContentPack, SpawnDef } from "./content.js";
import { defineErrors } from "./errors.js";

export const MapErrors = defineErrors({ MAP_FULL: "conflict" });

export type Tile = { x: number; y: number };

/**
 * How a march ended: a fight, nothing because the target was gone (depleted and not yet
 * respawned, or removed from the pack), or recalled before it arrived. Generic on purpose: any
 * target that can vanish before a march arrives ends the same way, and any march can be recalled.
 */
export type MarchResult =
    /** `loot`: what a march that beat a colony's garrison takes from it (colony targets only). */
    | ({ outcome: "fought"; loot?: Record<string, number> } & CombatResult)
    | { outcome: "no-target" }
    | { outcome: "recalled" }
    /**
     * A march that held a resource node: what it carried home and the units it lost defending the
     * node. A march driven off the node by another one carries nothing.
     */
    | { outcome: "gathered"; gathered: Record<string, number>; losses: Record<string, number> }
    /** The node was held by an allied march, so this one came home without a fight. */
    | { outcome: "occupied" };

/** A march due at a spawn. Spawn state is a pure function of every arrival at it. */
export type SpawnArrival = {
    spawnId: string;
    marchId: string;
    arrivesAt: Date;
    army: Army;
    /** The attacker's modifiers, snapshotted when the march was sent so every replay agrees. */
    modifiers: CombatModifier[];
};

export function distance(a: Tile, b: Tile): number {
    return Math.hypot(a.x - b.x, a.y - b.y);
}

/** One-way travel: straight-line distance × the pack's seconds per tile, rounded up, at least 1 s. */
export function travelSeconds(pack: ContentPack, from: Tile, to: Tile): number {
    return Math.max(1, Math.ceil(distance(from, to) * pack.map.secondsPerTile));
}

/** The centre of a colony anchored (top-left) at `position`; distances are measured from it. */
export function colonyCentre(pack: ContentPack, position: Tile): Tile {
    const half = (pack.map.colonySize - 1) / 2;
    return { x: position.x + half, y: position.y + half };
}

export type SpawnState = {
    /** Result of every arrival up to `now`, by march id. */
    results: Map<string, MarchResult>;
    up: boolean;
    /** When a depleted spawn comes back; null while it is up. */
    respawnsAt: Date | null;
    /**
     * The latest arrival time at which the spawn was up just before its first arrival then: a
     * replay of only the arrivals from this time on gives the same results for each of them.
     */
    restartAt: Date | null;
};

const byArrival = (a: SpawnArrival, b: SpawnArrival) =>
    a.arrivesAt.getTime() - b.arrivesAt.getTime() || (a.marchId < b.marchId ? -1 : 1);

/**
 * Replays the arrivals at a spawn up to `now`, in arrival order (ties broken by march id). An
 * arrival while the spawn is up fights its full army; a win depletes it until
 * `arrivesAt + respawnSeconds`. An arrival while it is gone gets `no-target`. Every arrival is
 * recorded when its march is sent, before it can happen, so every reader replays the same list and
 * reaches the same results, whichever colony is read first. Nothing ticks.
 */
export function replaySpawn(
    pack: ContentPack,
    spawnId: string,
    arrivals: SpawnArrival[],
    now: Date
): SpawnState {
    const spawn = pack.map.spawns.find((s) => s.id === spawnId);
    const level = spawn && levelOf(pack, spawn);
    const seen = new Set<string>();
    const due = arrivals
        .filter((a) => a.spawnId === spawnId && a.arrivesAt <= now)
        .filter((a) => !seen.has(a.marchId) && seen.add(a.marchId))
        .toSorted(byArrival);
    const results = new Map<string, MarchResult>();
    let respawnsAt: Date | null = null;
    let restartAt: Date | null = null;
    for (const [i, a] of due.entries()) {
        const first = i === 0 || due[i - 1].arrivesAt < a.arrivesAt;
        if (first && (!respawnsAt || a.arrivesAt >= respawnsAt)) {
            restartAt = a.arrivesAt;
        }
        if (!spawn || !level || (respawnsAt && a.arrivesAt < respawnsAt)) {
            results.set(a.marchId, { outcome: "no-target" });
            continue;
        }
        const fight = resolveCombat(pack, a.army, level.army, { attacker: a.modifiers });
        results.set(a.marchId, { outcome: "fought", ...fight });
        if (fight.winner === "attacker") {
            respawnsAt = new Date(a.arrivesAt.getTime() + spawn.respawnSeconds * 1000);
        }
    }
    const up = !!spawn && (!respawnsAt || now >= respawnsAt);
    return { results, up, respawnsAt: up ? null : respawnsAt, restartAt };
}

/**
 * Where a spawn's arrival rows can be cut: every row before the returned time can be deleted
 * without changing any later replay, if no reader still needs a deleted row's own result. Pass
 * the earliest arrival of a march without a stored result as `limit` (or less): the cut is the
 * latest time up to `limit` at which the spawn was up (see SpawnState.restartAt), so a replay
 * that starts there sees it up too. Null: nothing can be cut.
 */
export function spawnPruneBefore(
    pack: ContentPack,
    spawnId: string,
    arrivals: SpawnArrival[],
    limit: Date
): Date | null {
    return replaySpawn(pack, spawnId, arrivals, limit).restartAt;
}

export function levelOf(pack: ContentPack, spawn: SpawnDef) {
    return pack.encounters.find((e) => e.id === spawn.encounterId)?.levels[spawn.level - 1];
}

/** Blocks this close to the map's edge (in blocks) form the band new colonies are placed in. */
export const EDGE_BAND = 2;

/** FNV-1a: a small, stable string hash, so a colony id always maps to the same start tile. */
function hash(s: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    }
    return h >>> 0;
}

/**
 * Where a new colony goes, as its anchor (top-left) tile. The map is cut into blocks of
 * colonySize × colonySize tiles, aligned to multiples of colonySize, and a colony fills one block,
 * so colonies never partly overlap. A strip at the right or bottom edge narrower than a block
 * holds no colony. The id's hash picks a start block in the edge band (the outer EDGE_BAND rings
 * of blocks, row-major); from there the colony takes the next free block along the band, then, if
 * the band is full, the first free inner block in row-major order. Blocks holding a spawn or node
 * tile or an `occupied` anchor are skipped. Deterministic: the same id and the same map give the same
 * tile. Throws MAP_FULL.
 */
export function placeColony(pack: ContentPack, colonyId: string, occupied: Tile[]): Tile {
    const { width, height, colonySize: k, spawns, nodes } = pack.map;
    const blockOf = (t: Tile) => `${Math.floor(t.x / k) * k},${Math.floor(t.y / k) * k}`;
    const taken = new Set([...spawns, ...nodes, ...occupied].map(blockOf));
    const cols = Math.floor(width / k);
    const rows = Math.floor(height / k);
    const band: Tile[] = [];
    const inner: Tile[] = [];
    for (let by = 0; by < rows; by++) {
        for (let bx = 0; bx < cols; bx++) {
            const edge = Math.min(bx, by, cols - 1 - bx, rows - 1 - by) < EDGE_BAND;
            (edge ? band : inner).push({ x: bx * k, y: by * k });
        }
    }
    const start = hash(colonyId) % band.length;
    const order = [...band.slice(start), ...band.slice(0, start), ...inner];
    const tile = order.find((t) => !taken.has(`${t.x},${t.y}`));
    if (!tile) {
        throw MapErrors.MAP_FULL();
    }
    return tile;
}
