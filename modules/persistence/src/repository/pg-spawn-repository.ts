import type { SpawnReplayArrival, SpawnRepository } from "@4x-engine/core";
import { and, eq, inArray, isNull, lt, lte } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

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

    async removeBefore(spawnId: string, before: Date): Promise<number> {
        const removed = await this.db
            .delete(schema.spawnArrivals)
            .where(
                and(
                    eq(schema.spawnArrivals.spawnId, spawnId),
                    lt(schema.spawnArrivals.arrivesAt, before)
                )
            )
            .returning({ rallyId: schema.spawnArrivals.rallyId });

        const rallyIds = removed.flatMap(({ rallyId }) => (rallyId ? [rallyId] : []));
        if (rallyIds.length > 0) {
            await this.db.delete(schema.rallies).where(inArray(schema.rallies.id, rallyIds));
        }

        return removed.length;
    }

    async arrivals(upTo: Date, spawnIds?: Array<string>): Promise<Array<SpawnReplayArrival>> {
        if (spawnIds?.length === 0) {
            return [];
        }

        const arrivedByThen = lte(schema.spawnArrivals.arrivesAt, upTo);
        const atSpawns = spawnIds ? inArray(schema.spawnArrivals.spawnId, spawnIds) : undefined;

        const rows = await this.db
            .select()
            .from(schema.spawnArrivals)
            .where(and(arrivedByThen, atSpawns));
        return rows.map(({ rallyId, army, modifiers, ...arrival }) =>
            rallyId ? { ...arrival, rallyId } : { ...arrival, army: army!, modifiers: modifiers! }
        );
    }
}
