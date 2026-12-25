import type { MapPoint, MapPointRepository, MapPointState } from "@4x-engine/core";
import { and, eq, gt, inArray } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { mapPoints } from "../schema.js";

export class PgMapPointRepository implements MapPointRepository {
    constructor(private readonly db: Executor) {}

    async find({ worldId, pointId }: MapPoint): Promise<MapPointState | null> {
        const [state] = await this.db
            .select({ asOf: mapPoints.asOf, backAt: mapPoints.backAt })
            .from(mapPoints)
            .where(and(eq(mapPoints.worldId, worldId), eq(mapPoints.pointId, pointId)));

        return state ?? null;
    }

    async save({ worldId, pointId }: MapPoint, { asOf, backAt }: MapPointState): Promise<void> {
        await this.db
            .insert(mapPoints)
            .values({ worldId, pointId, asOf, backAt })
            .onConflictDoUpdate({
                target: [mapPoints.worldId, mapPoints.pointId],
                set: { asOf, backAt },
            });
    }

    async findGone(
        worldId: string,
        at: Date,
        pointIds?: ReadonlyArray<string>
    ): Promise<ReadonlyMap<string, Date>> {
        if (pointIds?.length === 0) {
            return new Map();
        }

        const rows = await this.db
            .select({ pointId: mapPoints.pointId, backAt: mapPoints.backAt })
            .from(mapPoints)
            .where(
                and(
                    eq(mapPoints.worldId, worldId),
                    gt(mapPoints.backAt, at),
                    pointIds && inArray(mapPoints.pointId, [...pointIds])
                )
            );

        return new Map(rows.flatMap(({ pointId, backAt }) => (backAt ? [[pointId, backAt]] : [])));
    }
}
