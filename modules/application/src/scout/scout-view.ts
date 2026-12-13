import type { Scout } from "@4x-engine/core";

export function toScoutView(scout: Scout) {
    return {
        id: scout.id,
        targetColonyId: scout.targetColonyId,
        startedAt: scout.startedAt.toISOString(),
        arrivesAt: scout.arrivesAt.toISOString(),
        returnsAt: scout.returnsAt.toISOString(),
        recalledAt: scout.recalledAt?.toISOString() ?? null,
    };
}

export type ScoutView = ReturnType<typeof toScoutView>;
