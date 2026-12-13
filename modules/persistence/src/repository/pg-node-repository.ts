import type { NodeArrival, NodeRepository } from "@4x-engine/core";
import { and, eq, inArray, lt, lte, min } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

export class PgNodeRepository implements NodeRepository {
    constructor(private readonly db: Executor) {}

    async addArrival(arrival: NodeArrival): Promise<void> {
        await this.db.insert(schema.nodeArrivals).values(arrival);
    }

    async removeArrival(marchId: string): Promise<void> {
        await this.db.delete(schema.nodeArrivals).where(eq(schema.nodeArrivals.marchId, marchId));
    }

    async recall(marchId: string, at: Date): Promise<void> {
        await this.db
            .update(schema.nodeArrivals)
            .set({ recalledAt: at })
            .where(eq(schema.nodeArrivals.marchId, marchId));
    }

    async removeBefore(nodeId: string, before: Date): Promise<number> {
        const removed = await this.db
            .delete(schema.nodeArrivals)
            .where(
                and(
                    eq(schema.nodeArrivals.nodeId, nodeId),
                    lt(schema.nodeArrivals.arrivesAt, before)
                )
            )
            .returning({ marchId: schema.nodeArrivals.marchId });

        return removed.length;
    }

    arrivals(upTo: Date, nodeIds?: Array<string>): Promise<Array<NodeArrival>> {
        if (nodeIds?.length === 0) {
            return Promise.resolve([]);
        }

        const arrivedByThen = lte(schema.nodeArrivals.arrivesAt, upTo);
        const atNodes = nodeIds ? inArray(schema.nodeArrivals.nodeId, nodeIds) : undefined;

        return this.db.select().from(schema.nodeArrivals).where(and(arrivedByThen, atNodes));
    }

    async earliest(): Promise<Date | null> {
        const [row] = await this.db
            .select({ earliest: min(schema.nodeArrivals.arrivesAt) })
            .from(schema.nodeArrivals);

        return row?.earliest ?? null;
    }
}
