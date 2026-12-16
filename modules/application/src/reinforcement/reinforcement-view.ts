import {
    isGarrisoning,
    reinforcementStatusAt,
    reinforcementSurvivors,
    type Base,
    type Reinforcement,
    type ReinforcementStatus,
} from "@4x-engine/core";

/**
 * One ally's deployment; `baseId` is the other base (the sender or the host), and `units` the
 * survivors of its fights at the host.
 */
export type ReinforcementView = {
    id: string;
    baseId: string;
    units: Record<string, number>;
    status: ReinforcementStatus;
    arrivesAt: string;
};

/** The sender's side also shows when recalled troops are home; null until recalled. */
export type OutboundReinforcementView = ReinforcementView & { returnsAt: string | null };

/** Allied troops travelling to or stationed at the base, oldest first. */
export function toGarrisonView(base: Base, asOf: Date): Array<ReinforcementView> {
    return base.reinforcements
        .filter((row) => row.hostBaseId === base.id && isGarrisoning(row, asOf))
        .map((row) => toReinforcementView(row, row.senderBaseId, asOf));
}

/** The base's troops out reinforcing allies, until they are home. */
export function toReinforcingView(base: Base, asOf: Date): Array<OutboundReinforcementView> {
    return base.reinforcements
        .filter((row) => row.senderBaseId === base.id && reinforcementStatusAt(row, asOf) !== null)
        .map((row) => ({
            ...toReinforcementView(row, row.hostBaseId, asOf),
            returnsAt: row.recall?.returnsAt.toISOString() ?? null,
        }));
}

function toReinforcementView(row: Reinforcement, baseId: string, asOf: Date): ReinforcementView {
    return {
        id: row.id,
        baseId,
        units: reinforcementSurvivors(row),
        status: reinforcementStatusAt(row, asOf)!,
        arrivesAt: row.arrivesAt.toISOString(),
    };
}
