import type { Allied } from "../alliance/alliance.js";
import type { MapPoint } from "../arrival/arrival.js";
import { resolveCombat, type Army, type CombatModifier } from "../combat/combat.js";
import type { ContentPack, NodeDef } from "../content/content-pack.js";
import { isThere, type MapPointState } from "../map/map-point.js";
import type { MarchResult } from "../march/march-result.js";
import { addAmounts, type Amounts } from "../shared/amounts.js";
import { defineErrors } from "../shared/domain-error.js";
import { withBonus } from "../shared/percent.js";
import { addSeconds, LAST_TIME, MS_PER_HOUR } from "../shared/time.js";

export const GatherErrors = defineErrors({ UNKNOWN_NODE: "invalid" });

/**
 * A node on one world's map. Every world has the same nodes (`map.json` is shared), so a node id
 * alone names one in each of them, and each world's has a state of its own.
 */
export type NodePoint = { worldId: string; nodeId: string };

export function nodeMapPoint({ worldId, nodeId }: NodePoint): MapPoint {
    return { worldId, pointId: `node:${nodeId}` };
}

/** A march that reaches a node, with what was fixed when it was sent. */
export type NodeVisitor = {
    marchId: string;
    /** The sender. Marches of one base never fight each other. */
    baseId: string;
    army: Army;
    modifiers: Array<CombatModifier>;
    /** The sender's `load` percent: raises what the march can carry. */
    loadPercent: number;
    /** The sender's `gatherSpeed` percent. */
    speedPercent: number;
    /** What it lost on a node before; only a march from before nodes kept their state has any. */
    losses?: Army;
};

/**
 * The march on a node. It gathers by the pack of the moment it took the node for as long as it
 * holds it: whatever a new version of the pack says of the node or of its units' `load`, it carries
 * and gathers what it set out to.
 */
export type NodeHolder = Pick<
    NodeVisitor,
    "marchId" | "baseId" | "modifiers" | "loadPercent" | "speedPercent"
> &
    Pick<NodeDef, "resource" | "ratePerHour" | "respawnSeconds"> & {
        /** The id of the end of its gathering on the scheduled list (see gatheringEndArrival). */
        endId: string;
        survivors: Army;
        /** What it lost taking the node and defending it so far. */
        losses: Army;
        /** The `load` of each of its units. */
        loads: Amounts;
        /** What it can carry: its survivors' loads, raised by `loadPercent`. */
        capacity: number;
        /** Gathered by `since`; it goes on from there at its rate. */
        carried: number;
        since: Date;
    };

/** What a point keeps while a march is on its node. */
export type HeldNode = MapPointState & { left: number; holder: NodeHolder };

/**
 * A fight the holder of a node defended, from the arriving march's side: `result` is that march's
 * `fought` result, and `lost` is what the holder had gathered and could no longer carry (it stays
 * in the node).
 */
export type NodeDefence = {
    attackerMarchId: string;
    attackerBaseId: string;
    at: Date;
    result: MarchResult;
    lost: Amounts;
};

/** What happens when a march reaches a node; see landAtNode. */
export type NodeLanding = {
    /** What to save of the node; null when nothing changed it. */
    state: MapPointState | null;
    /** How the march's visit ended at once; null when it holds the node now. */
    result: MarchResult | null;
    /** The fight that the holder before it defended, if any. */
    defence: NodeDefence | null;
    /** What that holder walks home with, when it was beaten. */
    beaten: MarchResult | null;
};

/** Gathering speed never drops below this share of the node's rate. */
const MIN_SPEED_PERCENT = -99;

/** Less than one whole unit can't be gathered, so a pool below it counts as empty. */
const MIN_GATHERABLE = 1;

/** What an army can carry: Σ count × the unit's `load`, × (1 + percent / 100). */
export function carryCapacity(pack: ContentPack, army: Army, percent = 0): number {
    return capacityOf(army, loadsOf(pack, army), percent);
}

function capacityOf(army: Army, loads: Amounts, percent: number): number {
    const unmodifiedCapacity = Object.entries(army).reduce(
        (sum, [unitId, count]) => sum + count * (loads[unitId] ?? 0),
        0
    );

    return Math.max(0, withBonus(unmodifiedCapacity, percent));
}

/** The `load` of each kind of unit in `army`, by the pack. */
function loadsOf(pack: ContentPack, army: Army): Amounts {
    return Object.fromEntries(
        Object.keys(army).map((unitId) => [
            unitId,
            pack.units.find((unit) => unit.id === unitId)?.stats?.load ?? 0,
        ])
    );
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

export function isHeld(state: MapPointState | null): state is HeldNode {
    return state !== null && state.left !== null && state.holder !== null;
}

/** What the node's pool holds at `at`, not counting what its holder has gathered so far. */
export function leftInNode(
    node: Pick<NodeDef, "amount">,
    state: Pick<MapPointState, "backAt" | "left"> | null,
    at: Date
): number {
    if (!isThere(state, at)) {
        return 0;
    }
    // One that was emptied and is back is full again, as is one that nobody has touched.
    return state?.left ?? node.amount;
}

/**
 * What happens when `visitor` reaches the node at `at`, whose state is `state`. It takes a node
 * that nobody holds, and gathers `rate × (1 + speedPercent / 100)` until it carries its capacity
 * or the pool runs dry (see gatheringEndsAt). An ally of the holder gets `occupied`, and any other
 * fights the holder's survivors: if it wins, it takes the node, and the loser leaves with what it
 * had gathered, up to what its survivors can carry; otherwise the holder goes on with its own. While
 * the node is empty, or not in the pack any more, the march gets `no-target`, and a holder isn't
 * disturbed. `endId` is what the end of its gathering is called, should it take the node.
 */
export function landAtNode(
    pack: ContentPack,
    nodeId: string,
    state: MapPointState | null,
    visitor: NodeVisitor,
    { at, allied, endId }: { at: Date; allied: Allied; endId: string }
): NodeLanding {
    const node = pack.map.nodes.find((candidate) => candidate.id === nodeId);
    const visit = { state: null, result: null, defence: null, beaten: null };
    if (!node || !isThere(state, at)) {
        return { ...visit, result: { outcome: "no-target" } };
    }

    if (!isHeld(state)) {
        const left = leftInNode(node, state, at);
        return { ...visit, state: takeNode(pack, node, left, visitor, { at, endId }) };
    }
    if (allied(visitor.baseId, state.holder.baseId, at)) {
        return { ...visit, state: { ...state, asOf: at }, result: { outcome: "occupied" } };
    }

    const fight = resolveCombat(pack, visitor.army, state.holder.survivors, {
        attacker: visitor.modifiers,
        defender: state.holder.modifiers,
    });
    const result: MarchResult = { outcome: "fought", ...fight };
    const { held, lost } = afterFight(state, fight.defenderLosses, at);
    const defence: NodeDefence = {
        attackerMarchId: visitor.marchId,
        attackerBaseId: visitor.baseId,
        at,
        result,
        lost,
    };
    if (fight.winner !== "attacker") {
        return { state: held, result, defence, beaten: null };
    }

    const left = leaveNode(held, at);
    const winner = { ...visitor, losses: fight.attackerLosses };
    return {
        state: takeNode(pack, node, leftInNode(node, left.state, at), winner, { at, endId }),
        result: null,
        defence,
        beaten: left.result,
    };
}

/** The node from `at` on, held by `visitor`, with `left` in it. */
function takeNode(
    pack: ContentPack,
    { resource, ratePerHour, respawnSeconds }: NodeDef,
    left: number,
    visitor: NodeVisitor,
    { at, endId }: { at: Date; endId: string }
): HeldNode {
    const { army, losses = {}, ...march } = visitor;
    const survivors = subtractLosses(army, losses);
    const loads = loadsOf(pack, survivors);
    const holder: NodeHolder = {
        ...march,
        resource,
        ratePerHour,
        respawnSeconds,
        endId,
        survivors,
        losses,
        loads,
        capacity: capacityOf(survivors, loads, visitor.loadPercent),
        carried: 0,
        since: at,
    };

    return { asOf: at, backAt: null, left, holder };
}

/**
 * The node after its holder lost `losses` in a fight at `at`: it keeps what it had gathered, up to
 * what its survivors can carry, and goes on from there. `lost` is what it dropped.
 */
function afterFight(
    state: HeldNode,
    losses: Army,
    at: Date
): { held: HeldNode; lost: NodeDefence["lost"] } {
    const { holder } = state;
    const survivors = subtractLosses(holder.survivors, losses);
    const capacity = capacityOf(survivors, holder.loads, holder.loadPercent);
    const carriedBefore = gatheredBy(state, at);
    const carried = Math.min(carriedBefore, capacity);
    const dropped = Math.floor(carriedBefore) - Math.floor(carried);

    return {
        held: {
            ...state,
            asOf: at,
            holder: {
                ...holder,
                survivors,
                losses: addAmounts(holder.losses, losses),
                capacity,
                carried,
                since: at,
            },
        },
        lost: dropped > 0 ? { [holder.resource]: dropped } : {},
    };
}

/** What the holder has gathered by `at`, not rounded: nothing ticks, it is worked out when read. */
function gatheredBy({ left, holder }: HeldNode, at: Date): number {
    // A server whose clock is ahead may have saved the node later than now.
    const gatheringMs = Math.max(0, at.getTime() - holder.since.getTime());

    return Math.min(holder.capacity, left, holder.carried + ratePerMs(holder) * gatheringMs);
}

function ratePerMs({ ratePerHour, speedPercent }: NodeHolder): number {
    return withBonus(ratePerHour, Math.max(MIN_SPEED_PERCENT, speedPercent)) / MS_PER_HOUR;
}

/** When the holder leaves if nothing else happens: it carries all it can, or the pool is dry. */
export function gatheringEndsAt({ left, holder }: HeldNode): Date {
    const stillToGather = Math.max(0, Math.min(holder.capacity, left) - holder.carried);
    const endsAtMs = holder.since.getTime() + Math.ceil(stillToGather / ratePerMs(holder));

    return new Date(Math.min(endsAtMs, LAST_TIME.getTime()));
}

/**
 * The holder leaves the node at `at`: full, beaten or called back. It takes along what it has
 * gathered, in whole units, and the pool loses just that. Once that empties it, the node is back
 * `respawnSeconds` later.
 */
export function leaveNode(
    state: HeldNode,
    at: Date
): { state: MapPointState; result: Extract<MarchResult, { outcome: "gathered" }> } {
    const { resource, losses, respawnSeconds } = state.holder;
    const gathered = Math.floor(gatheredBy(state, at));
    const left = state.left - gathered;
    const isEmpty = left < MIN_GATHERABLE;

    return {
        state: {
            asOf: at,
            backAt: isEmpty ? addSeconds(at, respawnSeconds) : null,
            left: isEmpty ? null : left,
            holder: null,
        },
        result: {
            outcome: "gathered",
            gathered: gathered > 0 ? { [resource]: gathered } : {},
            losses,
        },
    };
}
