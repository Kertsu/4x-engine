import type { Rally, RallyDeployment } from "@4x-engine/core";

export type RallyView = {
    rallyId: string;
    leaderColonyId: string;
    spawnId: string;
    phase: "gathering" | "marching";
    launchAt: string;
    arrivesAt: string;
    participantColonyIds: string[];
};

export function toRallyView(rally: Rally, participants: RallyDeployment[], now: Date): RallyView {
    return {
        rallyId: rally.id,
        leaderColonyId: rally.leader.colonyId,
        spawnId: rally.target.spawnId,
        phase: now < rally.launchAt ? "gathering" : "marching",
        launchAt: rally.launchAt.toISOString(),
        arrivesAt: rally.arrivesAt.toISOString(),
        participantColonyIds: participants.map(({ colonyId }) => colonyId),
    };
}
