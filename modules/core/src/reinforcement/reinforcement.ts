import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";
import type { Base } from "../base/base.js";
import type { Army, CombatModifier, CombatWinner } from "../combat/combat.js";
import { addAmounts, isEmpty } from "../shared/amounts.js";
import { addMilliseconds } from "../shared/time.js";

export type ReinforcementRecall = { at: Date; returnsAt: Date };

/** One attack or rally the deployment defended against, as its host landed it. */
export type ReinforcementDefence = {
    attackId: string;
    attackerBaseId: string;
    at: Date;
    winner: CombatWinner;
    lost: Army;
};

export type Reinforcement = {
    id: string;
    senderBaseId: string;
    hostBaseId: string;
    army: Army;
    modifiers: Array<CombatModifier>;
    startedAt: Date;
    arrivesAt: Date;
    /** Whether it has reached its host, saved once its arrival is processed (landReinforcement). */
    arrived: boolean;
    recall: ReinforcementRecall | null;
    returned: boolean;
    /** Every fight at the host, in landing order; written by the host's settles. */
    defences: Array<ReinforcementDefence>;
};

export type ReinforcementStatus = "travelling" | "stationed" | "returning";
export type RecalledReinforcement = Reinforcement & { recall: ReinforcementRecall };

/** The kind of a deployment's arrival on the scheduled list. */
export const REINFORCEMENT_ARRIVAL_KIND = "reinforcement";

/** The deployment's place on the scheduled list, with the deployment's own id. */
export function reinforcementArrival({
    id,
    senderBaseId,
    hostBaseId,
    arrivesAt,
}: Reinforcement): ScheduledArrival {
    return scheduleArrival({
        id,
        kind: REINFORCEMENT_ARRIVAL_KIND,
        stage: "reinforcement",
        dueAt: arrivesAt,
        baseIds: [senderBaseId, hostBaseId],
        point: null,
        detailId: id,
    });
}

/**
 * Null once it is home. One that starts after `now` was sent by a clock ahead: it is on its way from
 * the moment it is saved.
 */
export function reinforcementStatusAt(row: Reinforcement, now: Date): ReinforcementStatus | null {
    if (row.recall && now >= row.recall.at) {
        return now < row.recall.returnsAt ? "returning" : null;
    }
    return row.arrived ? "stationed" : "travelling";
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

/**
 * Whether the deployment is at its host for what lands there at `at`. One that arrives at that very
 * instant is, though its arrival may still be on the list: reinforcements come before rallies and
 * scouts (see ARRIVAL_STAGES), which are still settled lazily.
 */
function isAtHost({ arrivesAt, arrived, recall }: Reinforcement, at: Date): boolean {
    const reached = arrived ? arrivesAt <= at : arrivesAt.getTime() === at.getTime();
    return reached && !(recall && recall.at <= at);
}

/** The allied troops that defend the base at `at`: those of each deployment there that survive. */
export function stationedGarrisons(
    base: Pick<Base, "id" | "reinforcements">,
    at: Date
): Array<{ row: Reinforcement; army: Army }> {
    return base.reinforcements.flatMap((row) => {
        if (row.hostBaseId !== base.id || !isAtHost(row, at)) {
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
