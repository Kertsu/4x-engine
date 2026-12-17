import type { SpawnPoint, SpawnReplayArrival, SpawnRepository } from "@4x-engine/core";
import { and, eq, inArray, isNull, lt, lte, or, type SQL } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

type SpawnArrivalRow = typeof schema.spawnArrivals.$inferSelect;

export class PgSpawnRepository implements SpawnRepository {
    constructor(private readonly db: Executor) {}

    async addArrival(arrival: SpawnReplayArrival): Promise<void> {
        await this.db.insert(schema.spawnArrivals).values(arrival);
    }

    async removeArrival(marchId: string): Promise<void> {
        await this.db
            .delete(schema.spawnArrivals)
            .where(
                and(eq(schema.spawnArrivals.marchId, marchId), isNull(schema.spawnArrivals.rallyId))
            );
    }

    async removeBefore(point: SpawnPoint, before: Date): Promise<number> {
        const removed = await this.db
            .delete(schema.spawnArrivals)
            .where(and(atSpawns([point]), lt(schema.spawnArrivals.arrivesAt, before)))
            .returning({ rallyId: schema.spawnArrivals.rallyId });

        const rallyIds = removed.flatMap(({ rallyId }) => (rallyId ? [rallyId] : []));
        if (rallyIds.length > 0) {
            await this.db.delete(schema.rallies).where(inArray(schema.rallies.id, rallyIds));
        }

        return removed.length;
    }

    async arrivals(upTo: Date, points: Array<SpawnPoint>): Promise<Array<SpawnReplayArrival>> {
        if (points.length === 0) {
            return [];
        }

        return this.arrivalsWhere(and(lte(schema.spawnArrivals.arrivesAt, upTo), atSpawns(points)));
    }

    worldArrivals(worldId: string, upTo: Date): Promise<Array<SpawnReplayArrival>> {
        return this.arrivalsWhere(
            and(
                eq(schema.spawnArrivals.worldId, worldId),
                lte(schema.spawnArrivals.arrivesAt, upTo)
            )
        );
    }

    points(): Promise<Array<SpawnPoint>> {
        const { spawnArrivals } = schema;
        return this.db
            .select({ worldId: spawnArrivals.worldId, spawnId: spawnArrivals.spawnId })
            .from(spawnArrivals)
            .groupBy(spawnArrivals.worldId, spawnArrivals.spawnId);
    }

    private async arrivalsWhere(where: SQL | undefined): Promise<Array<SpawnReplayArrival>> {
        const rows = await this.db.select().from(schema.spawnArrivals).where(where);
        return rows.map(toArrival);
    }
}

function toArrival({ rallyId, army, modifiers, ...arrival }: SpawnArrivalRow): SpawnReplayArrival {
    return rallyId ? { ...arrival, rallyId } : { ...arrival, army: army!, modifiers: modifiers! };
}

/** The rows at any of `points`: each spawn id only on its own world's map. */
function atSpawns(points: Array<SpawnPoint>): SQL | undefined {
    const { spawnArrivals } = schema;
    const idsByWorld = new Map<string, Array<string>>();
    for (const { worldId, spawnId } of points) {
        idsByWorld.set(worldId, [...(idsByWorld.get(worldId) ?? []), spawnId]);
    }

    return or(
        ...[...idsByWorld].map(([worldId, ids]) =>
            and(eq(spawnArrivals.worldId, worldId), inArray(spawnArrivals.spawnId, ids))
        )
    );
}
