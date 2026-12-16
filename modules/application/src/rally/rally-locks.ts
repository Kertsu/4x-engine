import type { Rally, RallyRepository } from "@4x-engine/core";

function rallyParticipantIds({ leader, joins }: Rally): Array<string> {
    return [leader.baseId, ...joins.map(({ baseId }) => baseId)];
}

export function rallyReplayBaseIds(rally: Rally): Array<string> {
    return [
        ...rallyParticipantIds(rally),
        ...("baseId" in rally.target ? [rally.target.baseId] : []),
    ];
}

/** The alliance lock freezes its outbound rosters while planning a membership write. */
export async function membershipRallyBaseIds(
    rallies: RallyRepository,
    allianceId: string,
    changedBaseIds: Array<string>,
    earliestChange: Date
): Promise<Array<string>> {
    const changed = new Set(changedBaseIds);
    const outbound = await rallies.outbound(allianceId, earliestChange);
    return outbound.flatMap((rally) => {
        const rosterCanChange =
            rally.launchAt > earliestChange &&
            rallyParticipantIds(rally).some((id) => changed.has(id));
        const landingAllianceCanChange =
            "baseId" in rally.target &&
            (changed.has(rally.target.baseId) || changed.has(rally.leader.baseId));
        return rosterCanChange || landingAllianceCanChange ? rallyReplayBaseIds(rally) : [];
    });
}
