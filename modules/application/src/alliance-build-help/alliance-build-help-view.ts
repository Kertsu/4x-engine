import type { BuildHelpRequest } from "@4x-engine/core";

export function toBuildHelpView(request: BuildHelpRequest, viewerColonyId: string) {
    const { colonyId, buildingId, targetLevel, endsAt, help } = request;

    return {
        id: help.requestId,
        colonyId,
        buildingId,
        targetLevel,
        endsAt: endsAt.toISOString(),
        helpCount: help.helperColonyIds.length,
        helpedByYou: help.helperColonyIds.includes(viewerColonyId),
    };
}
