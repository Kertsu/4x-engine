import type { Army, CombatModifier, CombatResult } from "../combat/combat.js";
import type { MarchResult } from "../march/march-result.js";
import type { RallyStatus } from "../rally/rally.js";
import type { Amounts } from "../shared/amounts.js";

/** A landing recorded on the defender at dispatch; its result is set once on settlement. */
type AttackLanding = {
    marchId: string;
    attackerBaseId: string;
    arrivesAt: Date;
    result: AttackResult | null;
};

export type IncomingAttack = SoloBaseAttack | RallyBaseAttack;

/** A solo attack carries its own dispatch snapshot. */
export type SoloBaseAttack = AttackLanding & {
    army: Army;
    modifiers: Array<CombatModifier>;
    loadPercent: number;
};

/** The single landing row for a base rally; its roster lives in the rally and join rows. */
export type RallyBaseAttack = AttackLanding & {
    rallyId: string;
    /** Derived on settle, never persisted. Absent once the rally is no longer incoming. */
    rallyStatus?: RallyStatus;
};

export type AttackResult =
    | MarchResult
    | (Omit<CombatResult, "attackerLosses"> & {
          outcome: "fought";
          loot: Amounts;
          attackerResults: Record<string, Pick<CombatResult, "attackerLosses"> & { loot: Amounts }>;
      });

/** A shared landing gives each rally participant only their own march result. */
export function attackResultFor(result: AttackResult, baseId: string): MarchResult {
    if (!("attackerResults" in result)) {
        return result;
    }
    const { attackerResults, outcome, rounds, winner, defenderLosses } = result;
    const own = attackerResults[baseId];
    if (!own) {
        throw new Error(`missing attack result for rally participant ${baseId}`);
    }
    return { outcome, rounds, winner, defenderLosses, ...own };
}
