import type { AttackResult, IncomingAttack } from "./incoming-attack.js";

/** An attack as it is taken off the target. */
export type TakenAttack = {
    attackerBaseId: string;
    targetBaseId: string;
    /** Null, unless a server from before such attacks were on the list landed it itself. */
    result: AttackResult | null;
};

/**
 * Attacks on bases, a march's or a rally's, written once when that is sent or started. The row goes
 * when it lands, is ended or is called back: its arrival, or that of the rally's launch, is on the
 * list for as long.
 */
export type AttackRepository = {
    add(defenderBaseId: string, attack: IncomingAttack): Promise<void>;
    /** Removes the attack and returns it, or null if it is gone. A rally has its leader's march. */
    take(marchId: string): Promise<TakenAttack | null>;
    /**
     * The target of this march of the base while it attacks alone and hasn't landed; empty for any
     * other id, which may be whatever a client sent. A march never changes its target.
     */
    targetIds(attackerBaseId: string, marchId: string): Promise<Array<string>>;
    /** The allies whose troops are stationed at the attack's target when it lands. */
    defendingAllyIds(marchId: string): Promise<Array<string>>;
};
