import type { BuildHelpRequest } from "@4x-engine/core";

export function toBuildHelpView(request: BuildHelpRequest, viewerBaseId: string) {
    const { baseId, buildingId, slot, targetLevel, endsAt, help } = request;

    return {
        id: help.requestId,
        baseId,
        buildingId,
        slot,
        targetLevel,
        endsAt: endsAt.toISOString(),
        helpCount: help.helperBaseIds.length,
        helpedByYou: help.helperBaseIds.includes(viewerBaseId),
    };
}
