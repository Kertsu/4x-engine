import {
    CommonErrors,
    settleWith,
    type Base,
    type ContentPack,
    type Repositories,
    type SettleInputs,
    type SettleSources,
} from "@4x-engine/core";

import { snapshotReportProfiles } from "../report/report-profiles.js";

/** Where settleWith reads what bases share: the repositories of the current unit of work. */
export function settleSourcesOf(repositories: Repositories): SettleSources {
    return {
        spawnArrivals: (upTo, points) => repositories.spawns.arrivals(upTo, points),
        rallies: (ids) => repositories.rallies.findByIds(ids),
        nodeArrivals: (upTo, points) => repositories.nodes.arrivals(upTo, points),
        memberships: (baseIds) => repositories.alliances.memberships(baseIds),
        eventSchedules: (worldId) => repositories.events.schedules(worldId),
        savedWindows: (ids) => repositories.events.savedWindows(ids),
        alliancePoints: (query) => repositories.events.alliancePoints(query),
    };
}

/**
 * Settles a base to `now`. The outcomes of its marches at spawns and nodes depend on who else
 * reached those (see settleWith).
 */
export async function settleBase(
    pack: ContentPack,
    repositories: Repositories,
    base: Base,
    now: Date,
    options: Pick<SettleInputs, "landing"> = {}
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
