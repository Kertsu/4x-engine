import type { Account, AccountRepository, RefundListing } from "@4x-engine/core";
import { and, desc, eq, gte, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

export class PgAccountRepository implements AccountRepository {
    constructor(private readonly db: Executor) {}

    async create(account: Omit<Account, "refundCount">): Promise<void> {
        await this.db.insert(schema.accounts).values(account);
    }

    async findById(id: string): Promise<Account | null> {
        const [row] = await this.db
            .select()
            .from(schema.accounts)
            .where(eq(schema.accounts.id, id));

        return row ?? null;
    }

    lockForIdentities(id: string): Promise<boolean> {
        return this.lockForSessions(id);
    }

    async lockForSessions(id: string): Promise<boolean> {
        // "No key update" lets a base or a session that refers to the account be added meanwhile.
        const rows = await this.db
            .select({ id: schema.accounts.id })
            .from(schema.accounts)
            .where(eq(schema.accounts.id, id))
            .for("no key update");

        return rows.length === 1;
    }

    async listByRefunds({
        minRefunds,
        after,
        limit,
    }: RefundListing): Promise<ReadonlyArray<Account>> {
        const { refundCount, id } = schema.accounts;

        // `refund_count > 0` as it is written lets Postgres use the index of refunded accounts
        // with any `minRefunds`.
        return this.db
            .select()
            .from(schema.accounts)
            .where(
                and(
                    sql`${refundCount} > 0`,
                    gte(refundCount, minRefunds),
                    after
                        ? sql`(${refundCount}, ${id}) < (${after.refundCount}, ${after.id})`
                        : undefined
                )
            )
            .orderBy(desc(refundCount), desc(id))
            .limit(limit);
    }

    async recordRefund(id: string): Promise<void> {
        await this.db
            .update(schema.accounts)
            .set({ refundCount: sql`${schema.accounts.refundCount} + 1` })
            .where(eq(schema.accounts.id, id));
    }
}
