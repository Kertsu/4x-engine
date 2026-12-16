import {
    CommonErrors,
    settleWith,
    type Base,
    type ContentPack,
    type Repositories,
    type SettleSources,
} from "@4x-engine/core";

import { snapshotReportProfiles } from "../report/report-profiles.js";

/** Where settleWith reads other bases' state: the repositories of the current unit of work. */
export function settleSourcesOf(repositories: Repositories): SettleSources {
    return {
        base: (id) => repositories.bases.findById(id),
        spawnArrivals: (upTo, spawnIds) => repositories.spawns.arrivals(upTo, spawnIds),
        rallies: (ids) => repositories.rallies.findByIds(ids),
        nodeArrivals: (upTo, nodeIds) => repositories.nodes.arrivals(upTo, nodeIds),
        attackResult: (marchId) => repositories.attacks.result(marchId),
        transferArrivals: (id, after, upTo) => repositories.transfers.arrivals(id, after, upTo),
        scouts: repositories.scouts,
        memberships: (baseIds) => repositories.alliances.memberships(baseIds),
        eventSchedules: () => repositories.events.schedules(),
        alliancePoints: (allianceIds, endedAfter, exceptBaseId) =>
            repositories.events.alliancePoints(allianceIds, endedAfter, exceptBaseId),
        eventResults: (windowIds) => repositories.events.results(windowIds),
    };
}

/**
 * Settles a base to `now`. Its unresolved marches' outcomes depend on other bases: arrivals
 * at the same spawns, and the state of bases it attacks (see settleWith).
 */
export async function settleBase(
    pack: ContentPack,
    repositories: Repositories,
    base: Base,
    now: Date
): Promise<Base> {
    const settled = await settleWith(pack, settleSourcesOf(repositories), base, now);
    return snapshotReportProfiles(pack, repositories, settled);
}

/**
 * Throws `NOT_FOUND` for a base that doesn't exist or that another account owns, so a player
 * can't tell the two apart.
 */
export function requireOwnedBase<Owned extends Pick<Base, "accountId">>(
    base: Owned | null,
    accountId: string
): Owned {
    if (!base || base.accountId !== accountId) {
        throw CommonErrors.NOT_FOUND("base not found");
    }

    return base;
}
