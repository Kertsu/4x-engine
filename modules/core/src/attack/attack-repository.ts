import type { MarchResult } from "../march/march-result.js";
import type { IncomingAttack } from "./incoming-attack.js";

/**
 * Attacks on colonies, written once when a march is sent. The result is filled in once, by the
 * defender's first save past the landing, and the row is removed by a recall before arrival or
 * by pruning.
 */
export type AttackRepository = {
    add(defenderColonyId: string, attack: IncomingAttack): Promise<void>;
    remove(marchId: string): Promise<void>;
    /**
     * Deletes attacks that landed before `before` whose result the defender has stored and whose
     * march the attacker has saved with a result (or no longer keeps); returns how many.
     */
    prune(before: Date): Promise<number>;
    result(marchId: string): Promise<MarchResult | null>;
    /** The earliest arrival of an attack with no stored result, or null if there is none. */
    earliestPending(): Promise<Date | null>;
};
