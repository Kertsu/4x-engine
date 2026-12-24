import { rallyStatusAt, type Rally, type RallyStatus, type RallyTarget } from "@4x-engine/core";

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
export function toRallyViews(rallies: Array<Rally>, at: Date): Array<RallyView> {
    return rallies.flatMap((rally) => {
        const status = rallyStatusAt(rally, at);
        return status ? [toRallyView(rally.target, status)] : [];
    });
}
