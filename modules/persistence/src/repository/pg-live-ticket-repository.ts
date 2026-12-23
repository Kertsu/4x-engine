import type { LiveTicket, LiveTicketRepository } from "@4x-engine/core";
import { asc, inArray, lt, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { liveTickets } from "../schema.js";

export class PgLiveTicketRepository implements LiveTicketRepository {
    constructor(private readonly db: Executor) {}

    async create(ticket: LiveTicket): Promise<void> {
        await this.db.insert(liveTickets).values(ticket);
    }

    async redeem(hashes: ReadonlyArray<string>, now: Date): Promise<Array<LiveTicket>> {
        if (hashes.length === 0) {
            return [];
        }

        // One statement: of two that race, the second finds the rows gone.
        const deleted = await this.db
            .delete(liveTickets)
            .where(inArray(liveTickets.hash, [...hashes]))
            .returning();

        return deleted.filter(({ expiresAt }) => expiresAt > now);
    }

    async pruneExpired(before: Date, limit: number): Promise<number> {
        const old = this.db
            .select({ ctid: sql`ctid` })
            .from(liveTickets)
            .where(lt(liveTickets.expiresAt, before))
            .orderBy(asc(liveTickets.expiresAt))
            .limit(limit)
            .for("update", { skipLocked: true });

        // As an array the query runs once. After `in` it could run again, and pass the limit.
        const { rowCount } = await this.db
            .delete(liveTickets)
            .where(sql`ctid = any(array(${old}))`);
        return rowCount ?? 0;
    }
}
