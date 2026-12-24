import type { Scout, ScoutRepository } from "@4x-engine/core";
import { and, asc, eq, getTableColumns, gt, lt, notExists } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { arrivals, scouts } from "../schema.js";

const {
    lazyArrivesAt: _lazyArrivesAt,
    lazyReturnsAt: _lazyReturnsAt,
    lazyResult: _lazyResult,
    ...trip
} = getTableColumns(scouts);

export class PgScoutRepository implements ScoutRepository {
    constructor(private readonly db: Executor) {}

    async insert(scout: Scout): Promise<void> {
        await this.db.insert(scouts).values({ ...scout, lazyResult: {} });
    }

    async findById(id: string): Promise<Scout | null> {
        const [scout] = await this.db.select(trip).from(scouts).where(eq(scouts.id, id));
        return scout ?? null;
    }

    async recall({ id, recalledAt, returnsAt }: Scout): Promise<void> {
        await this.db.update(scouts).set({ recalledAt, returnsAt }).where(eq(scouts.id, id));
    }

    outgoing(baseId: string, now: Date): Promise<Array<Scout>> {
        return this.db
            .select(trip)
            .from(scouts)
            .where(and(eq(scouts.senderBaseId, baseId), gt(scouts.returnsAt, now)))
            .orderBy(asc(scouts.startedAt), asc(scouts.id));
    }

    async prune(before: Date): Promise<number> {
        const landing = this.db
            .select({ id: arrivals.id })
            .from(arrivals)
            .where(eq(arrivals.id, scouts.id));
        const removed = await this.db
            .delete(scouts)
            .where(and(lt(scouts.returnsAt, before), notExists(landing)))
            .returning({ id: scouts.id });
        return removed.length;
    }
}
