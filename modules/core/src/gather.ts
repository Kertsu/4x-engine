import { allianceAt, type Membership } from "./alliance.js";
import { resolveCombat, type Army, type CombatModifier } from "./combat.js";
import type { ContentPack } from "./content.js";
import { defineErrors } from "./errors.js";
import type { MarchResult } from "./map.js";

export const GatherErrors = defineErrors({ UNKNOWN_NODE: "invalid" });

/**
 * A march due at a resource node. Written when the march is sent and never changed, except that
 * a recall while the march is on the node sets `recalledAt` to the moment of the recall, which is
 * never in the past of any reader.
 */
export type NodeArrival = {
    nodeId: string;
    marchId: string;
    /** The sender. Marches of one colony never fight each other (see `Allied`). */
    colonyId: string;
    arrivesAt: Date;
    army: Army;
    /** Snapshotted when the march was sent, like a spawn arrival's. */
    modifiers: CombatModifier[];
    /** The sender's `load` percent when it was sent: raises what the march can carry. */
    loadPercent: number;
    /** The sender's `gatherSpeed` percent when it was sent. */
    speedPercent: number;
    recalledAt: Date | null;
};

/** How one march's visit to a node ended, and when it left the node. */
export type NodeVisit = { result: MarchResult; departsAt: Date };

/**
 * A fight the holder of a node defended against a later arrival, from the arriving march's side:
 * `result` is that march's `fought` result, and `lost` is what the holder had gathered and could
 * no longer carry (it stays in the node).
 */
export type NodeDefence = {
    marchId: string;
    attackerMarchId: string;
    attackerColonyId: string;
    at: Date;
    result: MarchResult;
    lost: Record<string, number>;
};

export type NodeState = {
    /** Every march that has left the node by `now`, by march id. */
    visits: Map<string, NodeVisit>;
    /** Every fight a holder defended by `now`, in time order. */
    defences: NodeDefence[];
    /** The march on the node at `now`, and when it will leave if nothing else arrives. */
    occupant: { marchId: string; colonyId: string; departsAt: Date } | null;
    /** What the pool holds, not counting what the occupant has gathered so far. */
    left: number;
    /** When an emptied node refills; null while it holds something. */
    respawnsAt: Date | null;
    /**
     * The latest arrival time at which the node was full and unoccupied just before its first
     * arrival then: a replay of only the arrivals from this time on gives the same results.
     */
    restartAt: Date | null;
};

/**
 * Whether march `a`, arriving, is on the same side as `b`, holding the node: then `a` doesn't
 * fight, it finds the node `occupied`.
 */
export type Allied = (a: NodeArrival, b: NodeArrival) => boolean;
export const sameColony: Allied = (a, b) => a.colonyId === b.colonyId;

/**
 * Marches of one colony, or of colonies in the same alliance when `a` arrives, from `history`
 * (every stint of both colonies). Membership changes are dated when they are made and never
 * rewrite the past, so every reader gets the same answer for any arrival it replays.
 */
export const alliedBy =
    (history: Membership[]): Allied =>
    (a, b) => {
        if (a.colonyId === b.colonyId) {
            return true;
        }
        const side = allianceAt(history, a.colonyId, a.arrivesAt);
        return side !== null && side === allianceAt(history, b.colonyId, a.arrivesAt);
    };

/** What an army can carry: Σ count × the unit's `load`, × (1 + percent / 100). */
export function carryCapacity(pack: ContentPack, army: Army, percent = 0): number {
    const base = Object.entries(army).reduce(
        (sum, [uid, n]) => sum + n * (pack.units.find((u) => u.id === uid)?.stats?.load ?? 0),
        0
    );
    return Math.max(0, base * (1 + percent / 100));
}

/** Gathering speed never drops below this share of the node's rate. */
const MIN_SPEED_PERCENT = -99;

const byArrival = (a: NodeArrival, b: NodeArrival) =>
    a.arrivesAt.getTime() - b.arrivesAt.getTime() || (a.marchId < b.marchId ? -1 : 1);

const minus = (army: Army, losses: Army): Army =>
    Object.fromEntries(
        Object.entries(army).flatMap(([u, n]) => {
            const left = n - (losses[u] ?? 0);
            return left > 0 ? [[u, left]] : [];
        })
    );

const addArmies = (a: Army, b: Army) => {
    const out = { ...a };
    for (const [uid, n] of Object.entries(b)) {
        out[uid] = (out[uid] ?? 0) + n;
    }
    return out;
};

/**
 * Replays the arrivals at a node up to `now`, in arrival order (ties by march id), like
 * replaySpawn. The first march to arrive takes the node and gathers
 * `rate × (1 + speedPercent / 100)` per second until it carries its capacity
 * (carryCapacity of its survivors) or the pool runs dry, then leaves. A recall makes it leave
 * earlier with what it has. A later arrival that isn't `allied` fights the occupant's survivors:
 * if it wins it takes the node and the loser leaves with what it had gathered, up to what its
 * survivors can carry; otherwise it leaves with its
 * survivors and the occupant goes on gathering with its own. The pool only loses what marches
 * carry away; once emptied it refills `respawnSeconds` later, and a march arriving before that
 * finds `no-target`. Every input is recorded before it happens, so every reader gets the same
 * result whichever colony is read first. Nothing ticks.
 */
export function replayNode(
    pack: ContentPack,
    nodeId: string,
    arrivals: NodeArrival[],
    now: Date,
    allied: Allied = sameColony
): NodeState {
    const node = pack.map.nodes.find((n) => n.id === nodeId);
    const seen = new Set<string>();
    const due = arrivals
        .filter((a) => a.nodeId === nodeId && a.arrivesAt <= now)
        .filter((a) => !seen.has(a.marchId) && seen.add(a.marchId))
        .toSorted(byArrival);
    const visits = new Map<string, NodeVisit>();
    const defences: NodeDefence[] = [];
    const leave = (a: NodeArrival, result: MarchResult, at: Date) =>
        visits.set(a.marchId, { result, departsAt: at });
    if (!node) {
        due.forEach((a) => leave(a, { outcome: "no-target" }, a.arrivesAt));
        const restartAt = due.at(-1)?.arrivesAt ?? null;
        return { visits, defences: [], occupant: null, left: 0, respawnsAt: null, restartAt };
    }
    let left = node.amount;
    let respawnsAt = null as Date | null;
    type Occupant = {
        a: NodeArrival;
        survivors: Army;
        losses: Army;
        /** Gathered by `since`; gathering goes on from there at `perMs`. */
        carried: number;
        since: number;
        perMs: number;
    };
    let occ = null as Occupant | null;
    const capacity = (o: Occupant) => carryCapacity(pack, o.survivors, o.a.loadPercent);
    const carriedAt = (o: Occupant, t: number) =>
        Math.min(capacity(o), left, o.carried + o.perMs * (t - o.since));
    const departure = (o: Occupant) => {
        const need = Math.max(0, Math.min(capacity(o), left) - o.carried);
        const full = o.since + Math.ceil(need / o.perMs);
        return Math.min(full, o.a.recalledAt?.getTime() ?? Infinity);
    };
    const depart = (o: Occupant, t: number) => {
        const gathered = Math.floor(carriedAt(o, t));
        left -= gathered;
        // Less than one whole unit can't be gathered, so the node counts as empty.
        if (left < 1) {
            left = 0;
            respawnsAt = new Date(t + node.respawnSeconds * 1000);
        }
        const amounts = gathered > 0 ? { [node.resource]: gathered } : {};
        leave(o.a, { outcome: "gathered", gathered: amounts, losses: o.losses }, new Date(t));
        occ = null;
    };
    const start = (a: NodeArrival, survivors: Army, losses: Army): Occupant => ({
        a,
        survivors,
        losses,
        carried: 0,
        since: a.arrivesAt.getTime(),
        perMs:
            (node.ratePerHour * (1 + Math.max(MIN_SPEED_PERCENT, a.speedPercent) / 100)) /
            3_600_000,
    });
    let restartAt = null as Date | null;
    for (const [i, a] of due.entries()) {
        const t = a.arrivesAt.getTime();
        // A march leaving at the moment another arrives is gone before it gets there.
        if (occ && departure(occ) <= t) {
            depart(occ, departure(occ));
        }
        if (respawnsAt && t >= respawnsAt.getTime()) {
            respawnsAt = null;
            left = node.amount;
        }
        const first = i === 0 || due[i - 1].arrivesAt.getTime() < t;
        if (first && !occ && !respawnsAt && left === node.amount) {
            restartAt = a.arrivesAt;
        }
        if (respawnsAt) {
            leave(a, { outcome: "no-target" }, a.arrivesAt);
        } else if (!occ) {
            occ = start(a, a.army, {});
        } else if (allied(a, occ.a)) {
            leave(a, { outcome: "occupied" }, a.arrivesAt);
        } else {
            const o: Occupant = occ;
            const fight = resolveCombat(pack, a.army, o.survivors, {
                attacker: a.modifiers,
                defender: o.a.modifiers,
            });
            const losses = addArmies(o.losses, fight.defenderLosses);
            const survivors = minus(o.survivors, fight.defenderLosses);
            // Either way the holder keeps what it had, up to what its survivors can carry.
            const held: Occupant = { ...o, survivors, losses, carried: 0, since: t };
            held.carried = Math.min(carriedAt(o, t), capacity(held));
            const dropped = Math.floor(carriedAt(o, t)) - Math.floor(held.carried);
            defences.push({
                marchId: o.a.marchId,
                attackerMarchId: a.marchId,
                attackerColonyId: a.colonyId,
                at: a.arrivesAt,
                result: { outcome: "fought", ...fight },
                lost: dropped > 0 ? { [node.resource]: dropped } : {},
            });
            if (fight.winner === "attacker") {
                depart(held, t);
                occ = start(a, minus(a.army, fight.attackerLosses), fight.attackerLosses);
            } else {
                leave(a, { outcome: "fought", ...fight }, a.arrivesAt);
                occ = held;
            }
        }
    }
    if (occ && departure(occ) <= now.getTime()) {
        depart(occ, departure(occ));
    }
    const current = occ;
    return {
        visits,
        defences,
        occupant: current && {
            marchId: current.a.marchId,
            colonyId: current.a.colonyId,
            departsAt: new Date(departure(current)),
        },
        left,
        respawnsAt,
        restartAt,
    };
}

/**
 * Where a node's arrival rows can be cut, like spawnPruneBefore: the latest arrival time up to
 * `limit` at which the node was full and nobody held it, so a replay that starts there starts the
 * same way. Pass the earliest arrival of a march without a stored result as `limit` (or less).
 */
export function nodePruneBefore(
    pack: ContentPack,
    nodeId: string,
    arrivals: NodeArrival[],
    limit: Date,
    allied: Allied = sameColony
): Date | null {
    return replayNode(pack, nodeId, arrivals, limit, allied).restartAt;
}
