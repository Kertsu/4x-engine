import {
    rallyMemberships,
    rallyStatusAt,
    type Rally,
    type RallyStatus,
    type RallyTarget,
    type Repositories,
} from "@4x-engine/core";

import { settleSourcesOf } from "../base/base-settlement.js";

export type RallyStatusView = Omit<RallyStatus, "launchAt" | "arrivesAt"> & {
    launchAt: string;
    arrivesAt: string;
};

export type RallyView = RallyStatusView & ({ spawnId: string } | { targetBaseId: string });

export function toRallyStatusView(status: RallyStatus): RallyStatusView {
    return {
        ...status,
        launchAt: status.launchAt.toISOString(),
        arrivesAt: status.arrivesAt.toISOString(),
    };
}

export function toRallyView(target: RallyTarget, status: RallyStatus): RallyView {
    return {
        ...toRallyStatusView(status),
        ...("spawnId" in target ? { spawnId: target.spawnId } : { targetBaseId: target.baseId }),
    };
}

/**
 * The rallies as `GET /bases/:id/rallies` lists them at `at`, also on the live alliance feed: those
 * still gathering or marching, with who is in them then.
 */
export async function toRallyViews(
    repositories: Repositories,
    rallies: Array<Rally>,
    at: Date
): Promise<Array<RallyView>> {
    const memberships = await rallyMemberships(settleSourcesOf(repositories), rallies);

    return rallies.flatMap((rally) => {
        const status = rallyStatusAt(rally, memberships, at);
        return status ? [toRallyView(rally.target, status)] : [];
    });
}
