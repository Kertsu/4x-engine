import type { CombatResult } from "../combat/combat.js";
import type { Amounts } from "../shared/amounts.js";

/**
 * How a march ended: a fight, nothing because the target was gone (depleted and not yet
 * respawned, or removed from the pack), or recalled before it arrived. Generic on purpose: any
 * target that can vanish before a march arrives ends the same way, and any march can be recalled.
 */
export type MarchResult =
    /** `loot`: what a march that beat a colony's garrison takes from it (colony targets only). */
    | ({ outcome: "fought"; loot?: Amounts } & CombatResult)
    | { outcome: "no-target" }
    | { outcome: "recalled" }
    /**
     * A march that held a resource node: what it carried home and the units it lost defending the
     * node. A march driven off the node by another one carries nothing.
     */
    | { outcome: "gathered"; gathered: Amounts; losses: Amounts }
    /** The node was held by an allied march, so this one came home without a fight. */
    | { outcome: "occupied" };

export type MarchOutcome = MarchResult["outcome"];
