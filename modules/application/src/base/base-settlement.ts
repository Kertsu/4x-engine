import {
    CommonErrors,
    settleWith,
    type Base,
    type ContentPack,
    type Repositories,
    type SettleOptions,
    type SettleSources,
} from "@4x-engine/core";

import { snapshotReportProfiles } from "../report/report-profiles.js";

/** Where settleWith reads other bases' state: the repositories of the current unit of work. */
export function settleSourcesOf(repositories: Repositories): SettleSources {
    return {
        base: (id) => repositories.bases.findById(id),
        spawnArrivals: (upTo, points) => repositories.spawns.arrivals(upTo, points),
        rallies: (ids) => repositories.rallies.findByIds(ids),
        nodeArrivals: (upTo, points) => repositories.nodes.arrivals(upTo, points),
        attackResult: (rallyId) => repositories.attacks.result(rallyId),
        hostFights: (ids) => repositories.reinforcements.fightsOf(ids),
        transfersLandingAt: (id, at) => repositories.transfers.landingAt(id, at),
        scouts: repositories.scouts,
        memberships: (baseIds) => repositories.alliances.memberships(baseIds),
        eventSchedules: () => repositories.events.schedules(),
        savedWindows: (ids) => repositories.events.savedWindows(ids),
        alliancePoints: (query) => repositories.events.alliancePoints(query),
    };
}

/**
 * Settles a base to `now`. Its unresolved marches' outcomes depend on other bases: arrivals
 * at the same spawns, and the state of bases its rallies attack (see settleWith).
 */
export async function settleBase(
    pack: ContentPack,
    repositories: Repositories,
    base: Base,
    now: Date,
    options: Omit<SettleOptions, "scope"> = {}
): Promise<Base> {
    const settled = await settleWith(pack, settleSourcesOf(repositories), base, now, options);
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
