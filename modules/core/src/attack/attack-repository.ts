import type { AttackResult, IncomingAttack } from "./incoming-attack.js";

/**
 * Attacks on colonies, written once when a march is sent. The result is filled in once, by the
 * defender's first save past the landing. A solo recall removes its row; a recalled rally
 * retains its row until pruning, like a rally that landed.
 */
export type AttackRepository = {
    add(defenderColonyId: string, attack: IncomingAttack): Promise<void>;
    remove(marchId: string): Promise<void>;
    /**
     * Deletes attacks before `before` whose result the defender and every participant have saved
     * (or no longer keep), including the attack's rally and joins; returns the attack count.
     */
    prune(before: Date): Promise<number>;
    result(attackId: string): Promise<AttackResult | null>;
    /** The earliest arrival of an attack with no stored result, or null if there is none. */
    earliestPending(): Promise<Date | null>;
};
