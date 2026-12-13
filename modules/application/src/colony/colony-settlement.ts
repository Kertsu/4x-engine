import {
    CommonErrors,
    settleWith,
    type Colony,
    type ContentPack,
    type Repositories,
    type SettleSources,
} from "@4x-engine/core";

import { snapshotReportProfiles } from "../report/report-profiles.js";

/** Where settleWith reads other colonies' state: the repositories of the current unit of work. */
export function settleSourcesOf(repositories: Repositories): SettleSources {
    return {
        colony: (id) => repositories.colonies.findById(id),
        spawnArrivals: (upTo, spawnIds) => repositories.spawns.arrivals(upTo, spawnIds),
        rallies: (ids) => repositories.rallies.findByIds(ids),
        nodeArrivals: (upTo, nodeIds) => repositories.nodes.arrivals(upTo, nodeIds),
        attackResult: (marchId) => repositories.attacks.result(marchId),
        transferArrivals: (id, after, upTo) => repositories.transfers.arrivals(id, after, upTo),
        scouts: repositories.scouts,
        memberships: (colonyIds) => repositories.alliances.memberships(colonyIds),
        eventSchedules: () => repositories.events.schedules(),
        alliancePoints: (allianceIds, endedAfter, exceptColonyId) =>
            repositories.events.alliancePoints(allianceIds, endedAfter, exceptColonyId),
        eventResults: (windowIds) => repositories.events.results(windowIds),
    };
}

/**
 * Settles a colony to `now`. Its unresolved marches' outcomes depend on other colonies: arrivals
 * at the same spawns, and the state of colonies it attacks (see settleWith).
 */
export async function settleColony(
    pack: ContentPack,
    repositories: Repositories,
    colony: Colony,
    now: Date
): Promise<Colony> {
    const settled = await settleWith(pack, settleSourcesOf(repositories), colony, now);
    return snapshotReportProfiles(pack, repositories.colonies, settled);
}

/**
 * Throws `NOT_FOUND` for a colony that doesn't exist or that another account owns, so a player
 * can't tell the two apart.
 */
export function requireOwnedColony<Owned extends Pick<Colony, "accountId">>(
    colony: Owned | null,
    accountId: string
): Owned {
    if (!colony || colony.accountId !== accountId) {
        throw CommonErrors.NOT_FOUND("colony not found");
    }

    return colony;
}
