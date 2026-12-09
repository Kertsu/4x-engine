import type { Army, CombatModifier } from "../combat/combat.js";
import type { MarchResult } from "../march/march-result.js";

/**
 * Another colony's march on its way to this one, recorded on this colony (the defender) when it
 * is sent. `army`, `modifiers` and `loadPercent` are the attacker's, snapshotted then, so landing
 * it never needs the attacker's state. `result` is null until a settle passes arrivesAt; the
 * attacker's march gets the same result.
 */
export type IncomingAttack = {
    marchId: string;
    attackerColonyId: string;
    arrivesAt: Date;
    army: Army;
    modifiers: CombatModifier[];
    loadPercent: number;
    result: MarchResult | null;
};
