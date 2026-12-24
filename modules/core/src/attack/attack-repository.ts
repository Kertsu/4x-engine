import type { AttackResult, IncomingAttack } from "./incoming-attack.js";

/** An attack that a march makes alone, as it is taken off the target. */
export type TakenAttack = {
    attackerBaseId: string;
    targetBaseId: string;
    /** Null, unless a server from before attacks were on the list landed it itself. */
    result: AttackResult | null;
};

/**
 * Attacks on bases, written once when a march is sent. A march's row goes when it lands, is ended
 * or is recalled: its arrival is on the list for as long. A rally's result is filled in once, by
 * the defender's first save past the landing, and its row stays until pruning, also when it was
 * recalled.
 */
export type AttackRepository = {
    add(defenderBaseId: string, attack: IncomingAttack): Promise<void>;
    /** Removes a march's attack and returns it, or null if it is gone. Never a rally's. */
    take(marchId: string): Promise<TakenAttack | null>;
    /**
     * The target of this march of the base while it attacks alone and hasn't landed; empty for any
     * other id, which may be whatever a client sent. A march never changes its target.
     */
    targetIds(attackerBaseId: string, marchId: string): Promise<Array<string>>;
    /** The allies whose troops are stationed at the attack's target when it lands. */
    defendingAllyIds(marchId: string): Promise<Array<string>>;
    /**
     * Deletes attacks before `before` whose result the defender and every participant have saved
     * (or no longer keep), including the attack's rally and joins; returns the attack count.
     */
    prune(before: Date): Promise<number>;
    result(attackId: string): Promise<AttackResult | null>;
    /** The earliest arrival of an attack with no stored result, or null if there is none. */
    earliestPending(): Promise<Date | null>;
};
