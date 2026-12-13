import type { Colony } from "../colony/colony.js";
import type { Army, CombatModifier, CombatWinner } from "../combat/combat.js";
import { addAmounts, isEmpty } from "../shared/amounts.js";
import { addMilliseconds } from "../shared/time.js";

export type ReinforcementRecall = { at: Date; returnsAt: Date };

/** One attack or rally the deployment defended against, as its host landed it. */
export type ReinforcementDefence = {
    attackId: string;
    attackerColonyId: string;
    at: Date;
    winner: CombatWinner;
    lost: Army;
};

export type Reinforcement = {
    id: string;
    senderColonyId: string;
    hostColonyId: string;
    army: Army;
    modifiers: Array<CombatModifier>;
    startedAt: Date;
    arrivesAt: Date;
    recall: ReinforcementRecall | null;
    returned: boolean;
    /** Every fight at the host, in landing order; written by the host's settles. */
    defences: Array<ReinforcementDefence>;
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

/** Every unit the deployment has lost in its defences so far. */
export function reinforcementLost(row: Reinforcement): Army {
    return row.defences.reduce<Army>((lost, defence) => addAmounts(lost, defence.lost), {});
}

/** The units still standing: the army sent less every loss. */
export function reinforcementSurvivors(row: Reinforcement): Army {
    const survivors = addAmounts(row.army, reinforcementLost(row), -1);
    return Object.fromEntries(Object.entries(survivors).filter(([, count]) => count > 0));
}

export function stationedGarrisons(
    colony: Pick<Colony, "id" | "reinforcements">,
    at: Date
): Array<{ row: Reinforcement; army: Army }> {
    return colony.reinforcements.flatMap((row) => {
        if (row.hostColonyId !== colony.id || reinforcementStatusAt(row, at) !== "stationed") {
            return [];
        }
        const army = reinforcementSurvivors(row);
        return isEmpty(army) ? [] : [{ row, army }];
    });
}

/**
 * Adds a defence. One that leaves no survivor ends the deployment: it walks home empty from the
 * landing, one full leg, unless it was already called back earlier.
 */
export function withDefence(row: Reinforcement, defence: ReinforcementDefence): Reinforcement {
    const defended = { ...row, defences: [...row.defences, defence] };
    if (!isEmpty(reinforcementSurvivors(defended)) || (row.recall && row.recall.at <= defence.at)) {
        return defended;
    }

    const legMs = row.arrivesAt.getTime() - row.startedAt.getTime();
    return {
        ...defended,
        recall: { at: defence.at, returnsAt: addMilliseconds(defence.at, legMs) },
    };
}
