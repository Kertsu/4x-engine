import type { Base } from "../base/base.js";
import type { Army, CombatModifier } from "../combat/combat.js";
import type { NodeArrival } from "../gather/node.js";
import type { SpawnArrival } from "../map/spawn.js";
import type { Tile } from "../map/tile.js";
import { defineErrors } from "../shared/domain-error.js";
import type { MarchResult } from "./march-result.js";

export const MarchErrors = defineErrors({
    UNKNOWN_SPAWN: "invalid",
    MARCH_LIMIT_REACHED: "conflict",
    MARCH_SIZE_EXCEEDED: "conflict",
    INSUFFICIENT_UNITS: "conflict",
    MARCH_NOT_RECALLABLE: "conflict",
    UNKNOWN_BASE: "invalid",
    TARGET_SHIELDED: "conflict",
    ALLIED_TARGET: "conflict",
});

/** Returned marches kept on the base as battle reports; older ones are dropped. */
export const KEPT_RETURNED_MARCHES = 5;

/** What a node march keeps: its snapshot for its arrival row (see NodeArrival), and its reports. */
export type GatherSnapshot = Pick<NodeArrival, "loadPercent" | "speedPercent" | "recalledAt"> & {
    /** The attackers' march ids of the fights on the node this march has filed a report for. */
    reportedAttackIds?: Array<string>;
    /** The units it has lost on the node it holds; once it has left, they are in its result. */
    losses?: Army;
};

/**
 * Units sent to a spawn or to another base. The fight happens at arrivesAt; survivors come home
 * at returnsAt. A recalled march never arrives: its arrivesAt becomes the moment it turned around.
 * A march has either `spawnId` (with `encounterId` and `level` copied from the spawn when it is
 * sent), `targetBaseId` or `nodeId`; `target` is the spawn's or node's tile or the base's
 * anchor tile. A march on a node has no result while it gathers, and its returnsAt is an estimate
 * until it leaves the node (see replayNode).
 * `result` is filled in when a settle passes arrivesAt; `returned` once survivors (and the
 * reward, on a win) have been added back to the base.
 */
export type March = {
    id: string;
    /**
     * The world whose map the march walks on: its base's when it was sent, for good. Its spawn,
     * node or target base is on that map.
     */
    worldId: string;
    spawnId: string | null;
    encounterId: string | null;
    level: number | null;
    targetBaseId: string | null;
    nodeId: string | null;
    target: Tile;
    army: Army;
    /** The attacker's modifiers when the march was sent; its fight uses these, not later ones. */
    modifiers: Array<CombatModifier>;
    /** Null for a march that isn't sent to a node. */
    gather: GatherSnapshot | null;
    rally?: { id: string; launchAt: Date; participantBaseIds?: Array<string> };
    startedAt: Date;
    arrivesAt: Date;
    returnsAt: Date;
    result: MarchResult | null;
    returned: boolean;
};

/** Where a march goes: everything about it that is fixed before it is sent. */
export type MarchDestination = Pick<
    March,
    | "id"
    | "spawnId"
    | "encounterId"
    | "level"
    | "targetBaseId"
    | "nodeId"
    | "gather"
    | "target"
    | "rally"
>;

export type MarchPhase = "outbound" | "gathering" | "returning" | "done";

export type RecallMode = "walk" | "instant";

export function marchSlotsUsed(base: Pick<Base, "id" | "marches" | "reinforcements">): number {
    return (
        base.marches.filter((march) => !march.returned).length +
        base.reinforcements.filter((row) => row.senderBaseId === base.id && !row.returned).length
    );
}

export function marchPhase(march: March, now: Date): MarchPhase {
    if (march.rally && !march.result && now < march.rally.launchAt) {
        return "gathering";
    }
    if (now < march.arrivesAt) {
        return "outbound";
    }
    if (isGathering(march, now)) {
        return "gathering";
    }
    return now < march.returnsAt ? "returning" : "done";
}

/** The units a march has lost so far: in its fight, or on the node it holds or held. */
export function marchLosses({ result, gather }: Pick<March, "result" | "gather">): Army {
    if (!result) {
        return gather?.losses ?? {};
    }
    if (result.outcome === "fought") {
        return result.attackerLosses;
    }
    return result.outcome === "gathered" ? result.losses : {};
}

/** Whether a march is on its node now: arrived, not yet left, not recalled before arriving. */
export function isGathering(march: March, now: Date): boolean {
    return march.nodeId !== null && !march.result && march.arrivesAt <= now;
}

/** A spawn march's arrival row, at the spawn on the march's map. */
export function arrivalOf(march: March): SpawnArrival {
    return {
        worldId: march.worldId,
        spawnId: march.spawnId!,
        marchId: march.id,
        arrivesAt: march.arrivesAt,
        army: march.army,
        modifiers: march.modifiers,
    };
}

/** A node march's arrival row, at the node on the march's map. */
export function nodeArrivalOf(baseId: string, march: March): NodeArrival {
    const { loadPercent, speedPercent, recalledAt } = march.gather!;

    return {
        worldId: march.worldId,
        nodeId: march.nodeId!,
        marchId: march.id,
        baseId,
        arrivesAt: march.arrivesAt,
        army: march.army,
        modifiers: march.modifiers,
        loadPercent,
        speedPercent,
        recalledAt,
    };
}
