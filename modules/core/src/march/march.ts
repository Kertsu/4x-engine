import type { Colony } from "../colony/colony.js";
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
    UNKNOWN_COLONY: "invalid",
    TARGET_SHIELDED: "conflict",
    ALLIED_TARGET: "conflict",
});

/** Returned marches kept on the colony as battle reports; older ones are dropped. */
export const KEPT_RETURNED_MARCHES = 5;

/** A node march's snapshot for its arrival row (see NodeArrival). */
export type GatherSnapshot = Pick<NodeArrival, "loadPercent" | "speedPercent" | "recalledAt">;

/**
 * Units sent to a spawn or to another colony. The fight happens at arrivesAt; survivors come home
 * at returnsAt. A recalled march never arrives: its arrivesAt becomes the moment it turned around.
 * A march has either `spawnId` (with `encounterId` and `level` copied from the spawn when it is
 * sent), `targetColonyId` or `nodeId`; `target` is the spawn's or node's tile or the colony's
 * anchor tile. A march on a node has no result while it gathers, and its returnsAt is an estimate
 * until it leaves the node (see replayNode).
 * `result` is filled in when a settle passes arrivesAt; `returned` once survivors (and the
 * reward, on a win) have been added back to the colony.
 */
export type March = {
    id: string;
    spawnId: string | null;
    encounterId: string | null;
    level: number | null;
    targetColonyId: string | null;
    nodeId: string | null;
    target: Tile;
    army: Army;
    /** The attacker's modifiers when the march was sent; its fight uses these, not later ones. */
    modifiers: Array<CombatModifier>;
    /** A node march's snapshot for its arrival row (see NodeArrival); null for other marches. */
    gather: GatherSnapshot | null;
    rally?: { id: string; launchAt: Date; participantColonyIds?: Array<string> };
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
    | "targetColonyId"
    | "nodeId"
    | "gather"
    | "target"
    | "rally"
>;

export type MarchPhase = "outbound" | "gathering" | "returning" | "done";

export type RecallMode = "walk" | "instant";

export function marchSlotsUsed(colony: Pick<Colony, "id" | "marches" | "reinforcements">): number {
    return (
        colony.marches.filter((march) => !march.returned).length +
        colony.reinforcements.filter((row) => row.senderColonyId === colony.id && !row.returned)
            .length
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

/** Whether a march is on its node now: arrived, not yet left, not recalled before arriving. */
export function isGathering(march: March, now: Date): boolean {
    return march.nodeId !== null && !march.result && march.arrivesAt <= now;
}

/** A spawn march's arrival row. */
export function arrivalOf(march: March): SpawnArrival {
    return {
        spawnId: march.spawnId!,
        marchId: march.id,
        arrivesAt: march.arrivesAt,
        army: march.army,
        modifiers: march.modifiers,
    };
}

/** A node march's arrival row. */
export function nodeArrivalOf(colonyId: string, march: March): NodeArrival {
    return {
        nodeId: march.nodeId!,
        marchId: march.id,
        colonyId,
        arrivesAt: march.arrivesAt,
        army: march.army,
        modifiers: march.modifiers,
        ...march.gather!,
    };
}
