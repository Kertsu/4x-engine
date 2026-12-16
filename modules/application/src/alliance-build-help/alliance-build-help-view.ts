import type { BuildHelpRequest } from "@4x-engine/core";

export function toBuildHelpView(request: BuildHelpRequest, viewerBaseId: string) {
    const { baseId, buildingId, targetLevel, endsAt, help } = request;

    return {
        id: help.requestId,
        baseId,
        buildingId,
        targetLevel,
        endsAt: endsAt.toISOString(),
        helpCount: help.helperBaseIds.length,
        helpedByYou: help.helperBaseIds.includes(viewerBaseId),
    };
}
