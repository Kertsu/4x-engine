import {
    isReversal,
    toldAt,
    type ProductReservation,
    type Receipt,
    type ReceiptGrant,
    type ReceiptKey,
    type ReceiptRefund,
    type ReceiptRepository,
    type ReservationChange,
    type SavedRefund,
    type StoreNotice,
    type VoidCursor,
} from "@4x-engine/core";
import { and, asc, eq, gte, isNull, lt, or, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { fromReceiptRow, toGrantColumns, toReceiptRow } from "../mapper/receipt-mapper.js";
import {
    productReservations,
    receipts,
    receiptVoidCursors,
    unmatchedReceiptVoids,
} from "../schema.js";

function matchingReceipt(key: ReceiptKey, table: typeof receipts | typeof unmatchedReceiptVoids) {
    return and(eq(table.provider, key.provider), eq(table.transactionId, key.transactionId));
}

function laterOf(time: Date, other: Date | null | undefined): Date {
    return other && other > time ? other : time;
}

export class PgReceiptRepository implements ReceiptRepository {
    constructor(private readonly db: Executor) {}

    async find(key: ReceiptKey): Promise<Receipt | null> {
        const [row] = await this.db.select().from(receipts).where(matchingReceipt(key, receipts));

        return row ? fromReceiptRow(row) : null;
    }

    async countGranted(
        baseId: string,
        products: ReadonlyArray<{ productId: string; since: Date | null }>
    ): Promise<ReadonlyMap<string, number>> {
        if (products.length === 0) {
            return new Map();
        }

        // One index range per product, its grants since the start of its period or all, read from
        // the index alone. An `or` for a missing start would read every grant of the product.
        const productIds = sql.param(products.map(({ productId }) => productId));
        const since = sql.param(products.map((product) => product.since?.toISOString() ?? null));
        const { rows } = await this.db.execute<{ product_id: string; granted: number }>(sql`
            select wanted.product_id, (
                select count(*)::int from ${receipts}
                where ${receipts.baseId} = ${baseId}
                    and ${receipts.productId} = wanted.product_id
                    and ${receipts.status} = 'granted'
                    and ${receipts.countedAt} >= coalesce(wanted.since, '-infinity')
            ) as granted
            from unnest(${productIds}::text[], ${since}::timestamptz[]) as wanted(product_id, since)
        `);
        return new Map(rows.map((row) => [row.product_id, row.granted]));
    }

    async lastCountedAt(
        baseId: string,
        productIds: ReadonlyArray<string>
    ): Promise<ReadonlyMap<string, Date>> {
        if (productIds.length === 0) {
            return new Map();
        }

        // The last index entry of each product's grants, not all of them.
        const { rows } = await this.db.execute<{ product_id: string; counted_at: string | null }>(
            sql`
                select wanted.product_id, (
                    select ${receipts.countedAt} from ${receipts}
                    where ${receipts.baseId} = ${baseId}
                        and ${receipts.productId} = wanted.product_id
                        and ${receipts.status} = 'granted'
                    order by ${receipts.countedAt} desc
                    limit 1
                ) as counted_at
                from unnest(${sql.param([...productIds])}::text[]) as wanted(product_id)
            `
        );
        return new Map(
            rows.flatMap(({ product_id: productId, counted_at: countedAt }) =>
                countedAt === null ? [] : [[productId, new Date(countedAt)] as const]
            )
        );
    }

    async insertIfNew(receipt: Receipt): Promise<boolean> {
        const inserted = await this.db
            .insert(receipts)
            .values(toReceiptRow(receipt))
            .onConflictDoNothing({ target: [receipts.provider, receipts.transactionId] })
            .returning({ transactionId: receipts.transactionId });

        return inserted.length > 0;
    }

    async markVoided(key: ReceiptKey, refund: ReceiptRefund): Promise<boolean> {
        const changed = await this.db
            .update(receipts)
            .set({ ...refund, status: "voided" })
            .where(and(matchingReceipt(key, receipts), eq(receipts.status, "granted")))
            .returning({ transactionId: receipts.transactionId });

        return changed.length > 0;
    }

    async markRestored(key: ReceiptKey, reversedAt: Date, grant: ReceiptGrant): Promise<boolean> {
        const changed = await this.db
            .update(receipts)
            .set({
                ...toGrantColumns(grant),
                status: "granted",
                voidedAt: null,
                unrecoveredItems: {},
                reversedAt,
            })
            .where(and(matchingReceipt(key, receipts), eq(receipts.status, "voided")))
            .returning({ transactionId: receipts.transactionId });

        return changed.length > 0;
    }

    async noteToldAt(key: ReceiptKey, notice: StoreNotice): Promise<void> {
        const at = toldAt(notice);
        const { column, status, change } = isReversal(notice)
            ? {
                  column: receipts.reversedAt,
                  status: "granted" as const,
                  change: { reversedAt: at },
              }
            : {
                  column: receipts.refundToldAt,
                  status: "voided" as const,
                  change: { refundToldAt: at },
              };
        await this.db
            .update(receipts)
            .set(change)
            .where(
                and(
                    matchingReceipt(key, receipts),
                    eq(receipts.status, status),
                    or(isNull(column), lt(column, at))
                )
            );
    }

    async savedRefunds(
        provider: string,
        transactionIds: ReadonlyArray<string>
    ): Promise<ReadonlyMap<string, SavedRefund>> {
        if (transactionIds.length === 0) {
            return new Map();
        }

        const wanted = (table: typeof receipts | typeof unmatchedReceiptVoids) =>
            and(
                eq(table.provider, provider),
                sql`${table.transactionId} = any(${sql.param([...transactionIds])}::text[])`
            );
        const rows = await this.db
            .select({
                transactionId: receipts.transactionId,
                status: sql<SavedRefund["status"]>`${receipts.status}`,
                voidedAt: receipts.voidedAt,
                refundToldAt: receipts.refundToldAt,
                reversedAt: receipts.reversedAt,
            })
            .from(receipts)
            .where(wanted(receipts))
            .unionAll(
                this.db
                    .select({
                        transactionId: unmatchedReceiptVoids.transactionId,
                        status: sql<SavedRefund["status"]>`'ungranted'`,
                        voidedAt: unmatchedReceiptVoids.voidedAt,
                        refundToldAt: sql<Date | null>`null::timestamptz`,
                        reversedAt: sql<Date | null>`null::timestamptz`,
                    })
                    .from(unmatchedReceiptVoids)
                    .where(wanted(unmatchedReceiptVoids))
            );

        // A purchase is in one of the two: a refund that is remembered refuses its receipt.
        return new Map(
            rows.map(({ transactionId, status, voidedAt, ...told }): [string, SavedRefund] => [
                transactionId,
                status === "ungranted"
                    ? { status, voidedAt: voidedAt! }
                    : { status, voidedAt, ...told },
            ])
        );
    }

    async hasUnmatchedVoid(key: ReceiptKey): Promise<boolean> {
        const [row] = await this.db
            .select({ transactionId: unmatchedReceiptVoids.transactionId })
            .from(unmatchedReceiptVoids)
            .where(matchingReceipt(key, unmatchedReceiptVoids));

        return row !== undefined;
    }

    async recordUnmatchedVoid(key: ReceiptKey, voidedAt: Date): Promise<void> {
        await this.db
            .insert(unmatchedReceiptVoids)
            .values({ ...key, voidedAt })
            .onConflictDoUpdate({
                target: [unmatchedReceiptVoids.provider, unmatchedReceiptVoids.transactionId],
                set: { voidedAt },
                setWhere: lt(unmatchedReceiptVoids.voidedAt, voidedAt),
            });
    }

    async forgetUnmatchedVoid(key: ReceiptKey): Promise<void> {
        await this.db
            .delete(unmatchedReceiptVoids)
            .where(matchingReceipt(key, unmatchedReceiptVoids));
    }

    async voidCursor(poll: string): Promise<VoidCursor | null> {
        const [cursor] = await this.db
            .select({
                through: receiptVoidCursors.through,
                answers: receiptVoidCursors.answers,
                readThrough: receiptVoidCursors.readThrough,
                leftTransactionIds: receiptVoidCursors.leftTransactionIds,
            })
            .from(receiptVoidCursors)
            .where(eq(receiptVoidCursors.provider, poll));

        return cursor ?? null;
    }

    async advanceVoidCursor(
        poll: string,
        from: VoidCursor | null,
        readThrough: Date,
        left?: Pick<VoidCursor, "through" | "leftTransactionIds">
    ): Promise<boolean> {
        const cursor = {
            through: laterOf(left?.through ?? readThrough, from?.through),
            answers: (from?.answers ?? 0) + 1,
            readThrough: laterOf(readThrough, from?.readThrough),
            leftTransactionIds: [...(left?.leftTransactionIds ?? [])],
        };
        const moved = from
            ? await this.db
                  .update(receiptVoidCursors)
                  .set(cursor)
                  .where(
                      and(
                          eq(receiptVoidCursors.provider, poll),
                          eq(receiptVoidCursors.through, from.through),
                          eq(receiptVoidCursors.answers, from.answers)
                      )
                  )
                  .returning({ provider: receiptVoidCursors.provider })
            : await this.db
                  .insert(receiptVoidCursors)
                  .values({ provider: poll, ...cursor })
                  .onConflictDoNothing()
                  .returning({ provider: receiptVoidCursors.provider });

        return moved.length > 0;
    }

    async addLeftRefunds(poll: string, transactionIds: ReadonlyArray<string>): Promise<void> {
        const added = sql.param([...transactionIds]);
        await this.db
            .update(receiptVoidCursors)
            .set({
                leftTransactionIds: sql`array(
                    select distinct unnest(${receiptVoidCursors.leftTransactionIds} || ${added}::text[])
                )`,
            })
            .where(eq(receiptVoidCursors.provider, poll));
    }

    async reservationsOf(baseId: string): Promise<Array<ProductReservation>> {
        return this.db
            .select()
            .from(productReservations)
            .where(eq(productReservations.baseId, baseId))
            .orderBy(asc(productReservations.firstReservedAt));
    }

    async lockReservations(baseId: string, productId: string): Promise<Array<ProductReservation>> {
        return this.db
            .select()
            .from(productReservations)
            .where(
                and(
                    eq(productReservations.baseId, baseId),
                    eq(productReservations.productId, productId)
                )
            )
            .orderBy(asc(productReservations.firstReservedAt))
            .for("update");
    }

    async saveReservation({ reservation, replaces }: ReservationChange): Promise<void> {
        if (!replaces) {
            await this.db.insert(productReservations).values(reservation);
            return;
        }

        await this.db
            .update(productReservations)
            .set(reservation)
            .where(
                and(
                    eq(productReservations.baseId, replaces.baseId),
                    eq(productReservations.productId, replaces.productId),
                    eq(productReservations.firstReservedAt, replaces.firstReservedAt)
                )
            );
    }

    async consumeReservation(
        baseId: string,
        productId: string,
        since: Date
    ): Promise<ProductReservation | null> {
        const oldest = this.db
            .select({ ctid: sql`ctid` })
            .from(productReservations)
            .where(
                and(
                    eq(productReservations.baseId, baseId),
                    eq(productReservations.productId, productId),
                    gte(productReservations.reservedAt, since)
                )
            )
            .orderBy(asc(productReservations.firstReservedAt))
            .limit(1)
            .for("update");

        const [consumed] = await this.db
            .delete(productReservations)
            .where(sql`ctid = any(array(${oldest}))`)
            .returning();
        return consumed ?? null;
    }

    /** Passes over reservations that a reserve or a receipt holds instead of waiting for them. */
    async pruneReservations({
        reservedBefore,
        expiredBefore,
        limit,
    }: {
        reservedBefore: Date;
        expiredBefore: Date;
        limit: number;
    }): Promise<number> {
        const old = this.db
            .select({ ctid: sql`ctid` })
            .from(productReservations)
            .where(
                and(
                    lt(productReservations.reservedAt, reservedBefore),
                    lt(productReservations.expiresAt, expiredBefore)
                )
            )
            .orderBy(asc(productReservations.reservedAt))
            .limit(limit)
            .for("update", { skipLocked: true });

        // As an array the query runs once. After `in` it could run again, and pass the limit.
        const { rowCount } = await this.db
            .delete(productReservations)
            .where(sql`ctid = any(array(${old}))`);
        return rowCount ?? 0;
    }
}
