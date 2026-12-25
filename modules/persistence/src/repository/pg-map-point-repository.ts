import type { MapPoint, MapPointRepository, MapPointState, ShownMapPoint } from "@4x-engine/core";
import { and, eq, gt, inArray, isNotNull, or, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { mapPoints, marches } from "../schema.js";

export class PgMapPointRepository implements MapPointRepository {
    constructor(private readonly db: Executor) {}

    async find({ worldId, pointId }: MapPoint): Promise<MapPointState | null> {
        const { asOf, backAt, left, holder } = mapPoints;
        const [row] = await this.db
            .select({ asOf, backAt, left, holder })
            .from(mapPoints)
            .where(and(eq(mapPoints.worldId, worldId), eq(mapPoints.pointId, pointId)));

        return row
            ? { ...row, holder: row.holder && { ...row.holder, since: new Date(row.holder.since) } }
            : null;
    }

    async save({ worldId, pointId }: MapPoint, state: MapPointState): Promise<void> {
        const { holder } = state;
        const row = {
            ...state,
            holder: holder && { ...holder, since: holder.since.toISOString() },
            holderMarchId: holder?.marchId ?? null,
        };
        await this.db
            .insert(mapPoints)
            .values({ worldId, pointId, ...row })
            .onConflictDoUpdate({ target: [mapPoints.worldId, mapPoints.pointId], set: row });
    }

    heldBy(baseIds: ReadonlyArray<string>, marchId?: string): Promise<Array<MapPoint>> {
        return this.db
            .select({ worldId: mapPoints.worldId, pointId: mapPoints.pointId })
            .from(mapPoints)
            .innerJoin(marches, eq(marches.id, mapPoints.holderMarchId))
            .where(
                and(
                    inArray(marches.baseId, [...baseIds]),
                    marchId === undefined ? undefined : eq(marches.id, marchId)
                )
            );
    }

    async findChanged(
        worldId: string,
        at: Date,
        pointIds?: ReadonlyArray<string>
    ): Promise<ReadonlyMap<string, ShownMapPoint>> {
        if (pointIds?.length === 0) {
            return new Map();
        }

        const { pointId, backAt, left, holder } = mapPoints;
        const holderBaseId = sql<string | null>`${holder} ->> 'baseId'`;
        const rows = await this.db
            .select({ pointId, backAt, left, holderBaseId })
            .from(mapPoints)
            .where(
                and(
                    eq(mapPoints.worldId, worldId),
                    or(gt(backAt, at), isNotNull(left)),
                    pointIds && inArray(pointId, [...pointIds])
                )
            );

        return new Map(rows.map(({ pointId: id, ...shown }) => [id, shown]));
    }
}
