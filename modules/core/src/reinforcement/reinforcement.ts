import type { Army, CombatModifier } from "../combat/combat.js";

export type ReinforcementRecall = { at: Date; returnsAt: Date };

export type Reinforcement = {
    id: string;
    senderColonyId: string;
    hostColonyId: string;
    army: Army;
    modifiers: CombatModifier[];
    startedAt: Date;
    arrivesAt: Date;
    recall: ReinforcementRecall | null;
    returned: boolean;
};

export type ReinforcementStatus = "travelling" | "stationed" | "returning";
export type RecalledReinforcement = Reinforcement & { recall: ReinforcementRecall };

export function reinforcementStatusAt(row: Reinforcement, now: Date): ReinforcementStatus | null {
    if (now < row.startedAt) {
        return null;
    }
    if (row.recall && now >= row.recall.at) {
        return now < row.recall.returnsAt ? "returning" : null;
    }
    return now < row.arrivesAt ? "travelling" : "stationed";
}

export function isGarrisoning(row: Reinforcement, now: Date): boolean {
    const status = reinforcementStatusAt(row, now);
    return status === "travelling" || status === "stationed";
}
