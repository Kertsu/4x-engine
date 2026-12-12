import type { RallyStatus, RallyTarget } from "@4x-engine/core";

export type RallyStatusView = Omit<RallyStatus, "launchAt" | "arrivesAt"> & {
    launchAt: string;
    arrivesAt: string;
};

export type RallyView = RallyStatusView & ({ spawnId: string } | { targetColonyId: string });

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
        ...("spawnId" in target
            ? { spawnId: target.spawnId }
            : { targetColonyId: target.colonyId }),
    };
}
