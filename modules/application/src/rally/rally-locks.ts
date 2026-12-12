import type { Rally, RallyRepository } from "@4x-engine/core";

function rallyParticipantIds({ leader, joins }: Rally): string[] {
    return [leader.colonyId, ...joins.map(({ colonyId }) => colonyId)];
}

export function rallyReplayColonyIds(rally: Rally): string[] {
    return [
        ...rallyParticipantIds(rally),
        ...("colonyId" in rally.target ? [rally.target.colonyId] : []),
    ];
}

/** The alliance lock freezes its outbound rosters while planning a membership write. */
export async function membershipRallyColonyIds(
    rallies: RallyRepository,
    allianceId: string,
    changedColonyIds: string[],
    earliestChange: Date
): Promise<string[]> {
    const changed = new Set(changedColonyIds);
    const outbound = await rallies.outbound(allianceId, earliestChange);
    return outbound.flatMap((rally) => {
        const rosterCanChange =
            rally.launchAt > earliestChange &&
            rallyParticipantIds(rally).some((id) => changed.has(id));
        const landingAllianceCanChange =
            "colonyId" in rally.target &&
            (changed.has(rally.target.colonyId) || changed.has(rally.leader.colonyId));
        return rosterCanChange || landingAllianceCanChange ? rallyReplayColonyIds(rally) : [];
    });
}
