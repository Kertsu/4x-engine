import type { SpawnArrival, SpawnRepository } from "@4x-engine/core";
import { and, eq, inArray, lt, lte } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

export class PgSpawnRepository implements SpawnRepository {
    constructor(private readonly db: Executor) {}

    async addArrival(arrival: SpawnArrival): Promise<void> {
        await this.db.insert(schema.spawnArrivals).values(arrival);
    }

    async removeArrival(marchId: string): Promise<void> {
        await this.db.delete(schema.spawnArrivals).where(eq(schema.spawnArrivals.marchId, marchId));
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
            .returning({ marchId: schema.spawnArrivals.marchId });

        return removed.length;
    }

    arrivals(upTo: Date, spawnIds?: string[]): Promise<SpawnArrival[]> {
        if (spawnIds?.length === 0) {
            return Promise.resolve([]);
        }

        const arrivedByThen = lte(schema.spawnArrivals.arrivesAt, upTo);
        const atSpawns = spawnIds ? inArray(schema.spawnArrivals.spawnId, spawnIds) : undefined;

        return this.db.select().from(schema.spawnArrivals).where(and(arrivedByThen, atSpawns));
    }
}
