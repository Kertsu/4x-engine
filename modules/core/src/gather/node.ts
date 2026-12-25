import { sameBase, type Allied } from "../alliance/alliance.js";
import { resolveCombat, type Army, type CombatModifier } from "../combat/combat.js";
import type { ContentPack, NodeDef } from "../content/content-pack.js";
import type { MarchResult } from "../march/march-result.js";
import { addAmounts, type Amounts } from "../shared/amounts.js";
import { dueArrivals } from "../shared/arrival-order.js";
import { defineErrors } from "../shared/domain-error.js";
import { withBonus } from "../shared/percent.js";
import { MS_PER_HOUR, MS_PER_SECOND } from "../shared/time.js";

export const GatherErrors = defineErrors({ UNKNOWN_NODE: "invalid" });

/**
 * A node on one world's map. Every world has the same nodes (`map.json` is shared), so a node id
 * alone names one in each of them, and each world's has a state of its own.
 */
export type NodePoint = { worldId: string; nodeId: string };

/** Whether `arrival` is at `point`: the same node on the same world's map. */
export function isAtNode(arrival: NodePoint, point: NodePoint): boolean {
    return arrival.worldId === point.worldId && arrival.nodeId === point.nodeId;
}

/**
 * A march due at a resource node. Written when the march is sent and never changed, except that
 * a recall while the march is on the node sets `recalledAt` to the moment of the recall, which is
 * never in the past of any reader.
 */
export type NodeArrival = NodePoint & {
    marchId: string;
    /** The sender. Marches of one base never fight each other (see `sameBase`). */
    baseId: string;
    arrivesAt: Date;
    army: Army;
    /** Snapshotted when the march was sent, so that every replay agrees. */
    modifiers: Array<CombatModifier>;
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
    attackerBaseId: string;
    at: Date;
    result: MarchResult;
    lost: Amounts;
};

/** `losses` are the units it lost taking the node and defending it so far. */
export type NodeOccupant = { marchId: string; baseId: string; departsAt: Date; losses: Army };

export type NodeState = {
    /** Every march that has left the node by `now`, by march id. */
    visits: Map<string, NodeVisit>;
    /** Every fight a holder defended by `now`, in time order. */
    defences: Array<NodeDefence>;
    /** The march on the node at `now`, and when it will leave if nothing else arrives. */
    occupant: NodeOccupant | null;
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

/** Gathering speed never drops below this share of the node's rate. */
const MIN_SPEED_PERCENT = -99;

/** Less than one whole unit can't be gathered, so a pool below it counts as empty. */
const MIN_GATHERABLE = 1;

/** What an army can carry: Σ count × the unit's `load`, × (1 + percent / 100). */
export function carryCapacity(pack: ContentPack, army: Army, percent = 0): number {
    const unmodifiedCapacity = Object.entries(army).reduce(
        (sum, [unitId, count]) =>
            sum + count * (pack.units.find((unit) => unit.id === unitId)?.stats?.load ?? 0),
        0
    );

    return Math.max(0, withBonus(unmodifiedCapacity, percent));
}

/** `army` without `losses`, leaving out units with none left. */
function subtractLosses(army: Army, losses: Army): Army {
    return Object.fromEntries(
        Object.entries(army).flatMap(([unitId, count]) => {
            const left = count - (losses[unitId] ?? 0);
            return left > 0 ? [[unitId, left]] : [];
        })
    );
}

/** The march on a node while a replay runs. */
type Occupant = {
    arrival: NodeArrival;
    survivors: Army;
    losses: Army;
    /** Gathered by `sinceMs`; gathering goes on from there at `perMs`. */
    carried: number;
    sinceMs: number;
    perMs: number;
};

/**
 * Replays the arrivals at a node up to `now`, in arrival order (ties by march id): only those on
 * the node's own world's map. The first march to arrive takes the node
 * and gathers `rate × (1 + speedPercent / 100)` per second until it carries its capacity
 * (carryCapacity of its survivors) or the pool runs dry, then leaves. A recall makes it leave
 * earlier with what it has. A later arrival that isn't `allied` fights the occupant's survivors:
 * if it wins it takes the node and the loser leaves with what it had gathered, up to what its
 * survivors can carry; otherwise it leaves with its survivors and the occupant goes on gathering
 * with its own. The pool only loses what marches carry away; once emptied it refills
 * `respawnSeconds` later, and a march arriving before that finds `no-target`. Every input is
 * recorded before it happens, so every reader gets the same result whichever base is read
 * first. Nothing ticks.
 */
export function replayNode(
    pack: ContentPack,
    point: NodePoint,
    arrivals: Array<NodeArrival>,
    now: Date,
    allied: Allied = sameBase
): NodeState {
    const node = pack.map.nodes.find((candidate) => candidate.id === point.nodeId);
    const due = dueArrivals(arrivals, (arrival) => isAtNode(arrival, point), now);

    if (!node) {
        return replayMissingNode(due);
    }

    return new NodeReplay(pack, node, allied).run(due, now);
}

/** A node the pack no longer has: every arrival finds `no-target`. */
function replayMissingNode(due: Array<NodeArrival>): NodeState {
    const visits = new Map<string, NodeVisit>();

    for (const arrival of due) {
        visits.set(arrival.marchId, {
            result: { outcome: "no-target" },
            departsAt: arrival.arrivesAt,
        });
    }

    return {
        visits,
        defences: [],
        occupant: null,
        left: 0,
        respawnsAt: null,
        restartAt: due.at(-1)?.arrivesAt ?? null,
    };
}

/** The state of one node while its arrivals are replayed in order. */
class NodeReplay {
    private readonly visits = new Map<string, NodeVisit>();
    private readonly defences: Array<NodeDefence> = [];
    private left: number;
    private respawnsAt: Date | null = null;
    private restartAt: Date | null = null;
    private occupant: Occupant | null = null;

    constructor(
        private readonly pack: ContentPack,
        private readonly node: NodeDef,
        private readonly allied: Allied
    ) {
        this.left = node.amount;
    }

    run(due: Array<NodeArrival>, now: Date): NodeState {
        for (const [index, arrival] of due.entries()) {
            const isFirstAtThisMoment =
                index === 0 || due[index - 1].arrivesAt.getTime() < arrival.arrivesAt.getTime();

            this.arrive(arrival, isFirstAtThisMoment);
        }

        if (this.occupant && this.departureOf(this.occupant) <= now.getTime()) {
            this.depart(this.occupant, this.departureOf(this.occupant));
        }

        return {
            visits: this.visits,
            defences: this.defences,
            occupant: this.occupant && {
                marchId: this.occupant.arrival.marchId,
                baseId: this.occupant.arrival.baseId,
                departsAt: new Date(this.departureOf(this.occupant)),
                losses: this.occupant.losses,
            },
            left: this.left,
            respawnsAt: this.respawnsAt,
            restartAt: this.restartAt,
        };
    }

    private arrive(arrival: NodeArrival, isFirstAtThisMoment: boolean) {
        const arrivesAtMs = arrival.arrivesAt.getTime();

        // A march leaving at the moment another arrives is gone before it gets there.
        if (this.occupant && this.departureOf(this.occupant) <= arrivesAtMs) {
            this.depart(this.occupant, this.departureOf(this.occupant));
        }

        if (this.respawnsAt && arrivesAtMs >= this.respawnsAt.getTime()) {
            this.respawnsAt = null;
            this.left = this.node.amount;
        }

        if (
            isFirstAtThisMoment &&
            !this.occupant &&
            !this.respawnsAt &&
            this.left === this.node.amount
        ) {
            this.restartAt = arrival.arrivesAt;
        }

        if (this.respawnsAt) {
            this.leave(arrival, { outcome: "no-target" }, arrival.arrivesAt);
        } else if (!this.occupant) {
            this.occupant = this.occupy(arrival, arrival.army, {});
        } else if (this.allied(arrival.baseId, this.occupant.arrival.baseId, arrival.arrivesAt)) {
            this.leave(arrival, { outcome: "occupied" }, arrival.arrivesAt);
        } else {
            this.challenge(this.occupant, arrival);
        }
    }

    /** A march that isn't allied with the occupant fights it for the node. */
    private challenge(holder: Occupant, arrival: NodeArrival) {
        const arrivesAtMs = arrival.arrivesAt.getTime();
        const fight = resolveCombat(this.pack, arrival.army, holder.survivors, {
            attacker: arrival.modifiers,
            defender: holder.arrival.modifiers,
        });

        // Either way the holder keeps what it had, up to what its survivors can carry.
        const carriedBefore = this.carriedAt(holder, arrivesAtMs);
        const held: Occupant = {
            ...holder,
            survivors: subtractLosses(holder.survivors, fight.defenderLosses),
            losses: addAmounts(holder.losses, fight.defenderLosses),
            carried: 0,
            sinceMs: arrivesAtMs,
        };
        held.carried = Math.min(carriedBefore, this.capacityOf(held));

        const dropped = Math.floor(carriedBefore) - Math.floor(held.carried);
        this.defences.push({
            marchId: holder.arrival.marchId,
            attackerMarchId: arrival.marchId,
            attackerBaseId: arrival.baseId,
            at: arrival.arrivesAt,
            result: { outcome: "fought", ...fight },
            lost: dropped > 0 ? { [this.node.resource]: dropped } : {},
        });

        if (fight.winner === "attacker") {
            this.depart(held, arrivesAtMs);
            this.occupant = this.occupy(
                arrival,
                subtractLosses(arrival.army, fight.attackerLosses),
                fight.attackerLosses
            );
        } else {
            this.leave(arrival, { outcome: "fought", ...fight }, arrival.arrivesAt);
            this.occupant = held;
        }
    }

    private occupy(arrival: NodeArrival, survivors: Army, losses: Army): Occupant {
        const speedPercent = Math.max(MIN_SPEED_PERCENT, arrival.speedPercent);

        return {
            arrival,
            survivors,
            losses,
            carried: 0,
            sinceMs: arrival.arrivesAt.getTime(),
            perMs: withBonus(this.node.ratePerHour, speedPercent) / MS_PER_HOUR,
        };
    }

    private capacityOf(occupant: Occupant): number {
        return carryCapacity(this.pack, occupant.survivors, occupant.arrival.loadPercent);
    }

    private carriedAt(occupant: Occupant, atMs: number): number {
        return Math.min(
            this.capacityOf(occupant),
            this.left,
            occupant.carried + occupant.perMs * (atMs - occupant.sinceMs)
        );
    }

    /** When the occupant leaves if nothing arrives: full, the pool dry, or recalled. */
    private departureOf(occupant: Occupant): number {
        const stillToGather = Math.max(
            0,
            Math.min(this.capacityOf(occupant), this.left) - occupant.carried
        );
        const fullAtMs = occupant.sinceMs + Math.ceil(stillToGather / occupant.perMs);

        return Math.min(fullAtMs, occupant.arrival.recalledAt?.getTime() ?? Infinity);
    }

    private depart(occupant: Occupant, atMs: number) {
        const gathered = Math.floor(this.carriedAt(occupant, atMs));

        this.left -= gathered;
        if (this.left < MIN_GATHERABLE) {
            this.left = 0;
            this.respawnsAt = new Date(atMs + this.node.respawnSeconds * MS_PER_SECOND);
        }

        const amounts = gathered > 0 ? { [this.node.resource]: gathered } : {};
        this.leave(
            occupant.arrival,
            { outcome: "gathered", gathered: amounts, losses: occupant.losses },
            new Date(atMs)
        );
        this.occupant = null;
    }

    private leave(arrival: NodeArrival, result: MarchResult, at: Date) {
        this.visits.set(arrival.marchId, { result, departsAt: at });
    }
}

/**
 * Where a node's arrival rows can be cut on one world's map without changing any later replay, if
 * no reader still needs the result of a deleted row: the latest arrival time up to `limit` at which
 * the node was full and nobody held it, so a replay that starts there starts the same way. Pass the
 * earliest arrival of a march without a stored result as `limit` (or less).
 */
export function nodePruneBefore(
    pack: ContentPack,
    point: NodePoint,
    arrivals: Array<NodeArrival>,
    limit: Date,
    allied: Allied = sameBase
): Date | null {
    return replayNode(pack, point, arrivals, limit, allied).restartAt;
}
