import type { Rally, RallyDeployment } from "@4x-engine/core";

export type RallyView = ({ spawnId: string } | { targetColonyId: string }) & {
    rallyId: string;
    leaderColonyId: string;
    phase: "gathering" | "marching";
    launchAt: string;
    arrivesAt: string;
    participantColonyIds: string[];
};

export function toRallyView(rally: Rally, participants: RallyDeployment[], now: Date): RallyView {
    return {
        rallyId: rally.id,
        leaderColonyId: rally.leader.colonyId,
        ...("spawnId" in rally.target
            ? { spawnId: rally.target.spawnId }
            : { targetColonyId: rally.target.colonyId }),
        phase: now < rally.launchAt ? "gathering" : "marching",
        launchAt: rally.launchAt.toISOString(),
        arrivesAt: rally.arrivesAt.toISOString(),
        participantColonyIds: participants.map(({ colonyId }) => colonyId),
    };
}
