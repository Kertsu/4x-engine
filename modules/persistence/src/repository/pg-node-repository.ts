import type { NodeArrival, NodePoint, NodeRepository } from "@4x-engine/core";
import { and, eq, inArray, lt, lte, min, or, type SQL } from "drizzle-orm";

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

    async removeBefore(point: NodePoint, before: Date): Promise<number> {
        const removed = await this.db
            .delete(schema.nodeArrivals)
            .where(and(atNodes([point]), lt(schema.nodeArrivals.arrivesAt, before)))
            .returning({ marchId: schema.nodeArrivals.marchId });

        return removed.length;
    }

    arrivals(upTo: Date, points: Array<NodePoint>): Promise<Array<NodeArrival>> {
        if (points.length === 0) {
            return Promise.resolve([]);
        }

        return this.db
            .select()
            .from(schema.nodeArrivals)
            .where(and(lte(schema.nodeArrivals.arrivesAt, upTo), atNodes(points)));
    }

    worldArrivals(worldId: string, upTo: Date): Promise<Array<NodeArrival>> {
        return this.db
            .select()
            .from(schema.nodeArrivals)
            .where(
                and(
                    eq(schema.nodeArrivals.worldId, worldId),
                    lte(schema.nodeArrivals.arrivesAt, upTo)
                )
            );
    }

    points(): Promise<Array<NodePoint>> {
        const { nodeArrivals } = schema;
        return this.db
            .select({ worldId: nodeArrivals.worldId, nodeId: nodeArrivals.nodeId })
            .from(nodeArrivals)
            .groupBy(nodeArrivals.worldId, nodeArrivals.nodeId);
    }

    async earliest(): Promise<Date | null> {
        const [row] = await this.db
            .select({ earliest: min(schema.nodeArrivals.arrivesAt) })
            .from(schema.nodeArrivals);

        return row?.earliest ?? null;
    }
}

/** The rows at any of `points`: each node id only on its own world's map. */
function atNodes(points: Array<NodePoint>): SQL | undefined {
    const { nodeArrivals } = schema;
    const idsByWorld = new Map<string, Array<string>>();
    for (const { worldId, nodeId } of points) {
        idsByWorld.set(worldId, [...(idsByWorld.get(worldId) ?? []), nodeId]);
    }

    return or(
        ...[...idsByWorld].map(([worldId, ids]) =>
            and(eq(nodeArrivals.worldId, worldId), inArray(nodeArrivals.nodeId, ids))
        )
    );
}
