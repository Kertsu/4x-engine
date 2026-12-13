import {
    isGarrisoning,
    reinforcementStatusAt,
    reinforcementSurvivors,
    type Colony,
    type Reinforcement,
    type ReinforcementStatus,
} from "@4x-engine/core";

/**
 * One ally's deployment; `colonyId` is the other colony (the sender or the host), and `units` the
 * survivors of its fights at the host.
 */
export type ReinforcementView = {
    id: string;
    colonyId: string;
    units: Record<string, number>;
    status: ReinforcementStatus;
    arrivesAt: string;
};

/** The sender's side also shows when recalled troops are home; null until recalled. */
export type OutboundReinforcementView = ReinforcementView & { returnsAt: string | null };

/** Allied troops travelling to or stationed at the colony, oldest first. */
export function toGarrisonView(colony: Colony, asOf: Date): Array<ReinforcementView> {
    return colony.reinforcements
        .filter((row) => row.hostColonyId === colony.id && isGarrisoning(row, asOf))
        .map((row) => toReinforcementView(row, row.senderColonyId, asOf));
}

/** The colony's troops out reinforcing allies, until they are home. */
export function toReinforcingView(colony: Colony, asOf: Date): Array<OutboundReinforcementView> {
    return colony.reinforcements
        .filter(
            (row) => row.senderColonyId === colony.id && reinforcementStatusAt(row, asOf) !== null
        )
        .map((row) => ({
            ...toReinforcementView(row, row.hostColonyId, asOf),
            returnsAt: row.recall?.returnsAt.toISOString() ?? null,
        }));
}

function toReinforcementView(row: Reinforcement, colonyId: string, asOf: Date): ReinforcementView {
    return {
        id: row.id,
        colonyId,
        units: reinforcementSurvivors(row),
        status: reinforcementStatusAt(row, asOf)!,
        arrivesAt: row.arrivesAt.toISOString(),
    };
}
