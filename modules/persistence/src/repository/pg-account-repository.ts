import type {
    Account,
    AccountDeletion,
    AccountRepository,
    DueDeletion,
    RefundListing,
} from "@4x-engine/core";
import { and, asc, desc, eq, gt, gte, isNotNull, isNull, lte, or, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

export class PgAccountRepository implements AccountRepository {
    constructor(private readonly db: Executor) {}

    async create(account: Pick<Account, "id" | "createdAt">): Promise<void> {
        await this.db.insert(schema.accounts).values(account);
    }

    async findById(id: string): Promise<Account | null> {
        const [row] = await this.db
            .select()
            .from(schema.accounts)
            .where(eq(schema.accounts.id, id));

        return row ? toAccount(row) : null;
    }

    lockForIdentities(id: string): Promise<Account | null> {
        return this.lockForSessions(id);
    }

    async lockForSessions(id: string): Promise<Account | null> {
        // "No key update" lets a base or a session that refers to the account be added meanwhile.
        const [row] = await this.db
            .select()
            .from(schema.accounts)
            .where(eq(schema.accounts.id, id))
            .for("no key update");

        return row ? toAccount(row) : null;
    }

    async scheduleDeletion(id: string, deletion: AccountDeletion): Promise<void> {
        await this.db
            .update(schema.accounts)
            .set({
                deletionRequestedAt: deletion.requestedAt,
                deletesAt: deletion.deletesAt,
                deletionActor: deletion.actor,
            })
            .where(eq(schema.accounts.id, id));
    }

    async cancelDeletion(id: string): Promise<void> {
        const { accounts } = schema;
        await this.db
            .update(accounts)
            .set({ deletionRequestedAt: null, deletesAt: null, deletionActor: null })
            .where(and(eq(accounts.id, id), isNull(accounts.deletedAt)));
    }

    listDueForDeletion({
        dueBy,
        after,
        limit,
    }: {
        dueBy: Date;
        after: DueDeletion | null;
        limit: number;
    }): Promise<ReadonlyArray<DueDeletion>> {
        const { id, deletesAt, deletedAt } = schema.accounts;

        // Every condition of the index of waiting deletions, so Postgres reads only that.
        return this.db
            .select({ id, deletesAt: sql<Date>`${deletesAt}`.mapWith(deletesAt) })
            .from(schema.accounts)
            .where(
                and(
                    isNotNull(deletesAt),
                    isNull(deletedAt),
                    lte(deletesAt, dueBy),
                    after
                        ? sql`(${deletesAt}, ${id}) > (${after.deletesAt}, ${after.id})`
                        : undefined
                )
            )
            .orderBy(asc(deletesAt), asc(id))
            .limit(limit);
    }

    async lockForDeletion(id: string): Promise<Account | null> {
        const [row] = await this.db
            .select()
            .from(schema.accounts)
            .where(eq(schema.accounts.id, id))
            .for("update");

        return row ? toAccount(row) : null;
    }

    async holdOffDeletion(id: string, now: Date): Promise<boolean> {
        const { accounts } = schema;
        // The conditions are part of the locking query: Postgres checks them again on the row as
        // it is after a wait, and takes no lock on a row that doesn't meet them.
        const [row] = await this.db
            .select({ id: accounts.id })
            .from(accounts)
            .where(
                and(
                    eq(accounts.id, id),
                    isNull(accounts.deletedAt),
                    or(isNull(accounts.deletesAt), gt(accounts.deletesAt, now))
                )
            )
            .for("key share");

        return row !== undefined;
    }

    async markDeleted(id: string, at: Date): Promise<void> {
        await this.db
            .update(schema.accounts)
            .set({ deletedAt: at })
            .where(eq(schema.accounts.id, id));
    }

    async isDeleted(id: string): Promise<boolean> {
        const [row] = await this.db
            .select({ deletedAt: schema.accounts.deletedAt })
            .from(schema.accounts)
            .where(eq(schema.accounts.id, id));

        return Boolean(row?.deletedAt);
    }

    async listByRefunds({
        minRefunds,
        after,
        limit,
    }: RefundListing): Promise<ReadonlyArray<Account>> {
        const { refundCount, id } = schema.accounts;

        // `refund_count > 0` as it is written lets Postgres use the index of refunded accounts
        // with any `minRefunds`.
        const rows = await this.db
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
        return rows.map(toAccount);
    }

    async recordRefund(id: string): Promise<void> {
        await this.db
            .update(schema.accounts)
            .set({ refundCount: sql`${schema.accounts.refundCount} + 1` })
            .where(eq(schema.accounts.id, id));
    }

    async withdrawRefund(id: string): Promise<void> {
        await this.db
            .update(schema.accounts)
            .set({ refundCount: sql`greatest(${schema.accounts.refundCount} - 1, 0)` })
            .where(eq(schema.accounts.id, id));
    }
}

function toAccount({
    deletionRequestedAt,
    deletesAt,
    deletionActor,
    ...row
}: typeof schema.accounts.$inferSelect): Account {
    return {
        ...row,
        deletion:
            deletionRequestedAt && deletesAt
                ? { requestedAt: deletionRequestedAt, deletesAt, actor: deletionActor }
                : null,
    };
}
