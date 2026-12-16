import type {
    ProductReservation,
    Receipt,
    ReceiptKey,
    ReceiptRefund,
    ReceiptRepository,
} from "@4x-engine/core";
import { and, asc, count, eq, gte, inArray, lt, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { fromReceiptRow, toReceiptRow } from "../mapper/receipt-mapper.js";
import {
    productReservations,
    receipts,
    receiptVoidCursors,
    unmatchedReceiptVoids,
} from "../schema.js";

function matchingReceipt(key: ReceiptKey, table: typeof receipts | typeof unmatchedReceiptVoids) {
    return and(eq(table.provider, key.provider), eq(table.transactionId, key.transactionId));
}

export class PgReceiptRepository implements ReceiptRepository {
    constructor(private readonly db: Executor) {}

    async find(key: ReceiptKey): Promise<Receipt | null> {
        const [row] = await this.db.select().from(receipts).where(matchingReceipt(key, receipts));

        return row ? fromReceiptRow(row) : null;
    }

    async countGrantedByProduct(
        baseId: string,
        productIds: Array<string>
    ): Promise<ReadonlyMap<string, number>> {
        if (productIds.length === 0) {
            return new Map();
        }

        const grants = await this.db
            .select({ productId: receipts.productId, granted: count() })
            .from(receipts)
            .where(
                and(
                    eq(receipts.baseId, baseId),
                    inArray(receipts.productId, productIds),
                    eq(receipts.status, "granted")
                )
            )
            .groupBy(receipts.productId);
        return new Map(grants.map(({ productId, granted }) => [productId, granted]));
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
            .onConflictDoNothing();
    }

    async voidCursor(provider: string): Promise<Date | null> {
        const [row] = await this.db
            .select({ through: receiptVoidCursors.through })
            .from(receiptVoidCursors)
            .where(eq(receiptVoidCursors.provider, provider));

        return row?.through ?? null;
    }

    async advanceVoidCursor(provider: string, through: Date): Promise<void> {
        await this.db
            .insert(receiptVoidCursors)
            .values({ provider, through })
            .onConflictDoUpdate({
                target: receiptVoidCursors.provider,
                set: { through: sql`greatest(${receiptVoidCursors.through}, excluded.through)` },
            });
    }

    async reservationsOf(baseId: string): Promise<Array<ProductReservation>> {
        return this.db
            .select()
            .from(productReservations)
            .where(eq(productReservations.baseId, baseId));
    }

    async reserve({
        baseId,
        productId,
        at,
        expiresAt,
    }: Pick<ProductReservation, "baseId" | "productId" | "expiresAt"> & {
        at: Date;
    }): Promise<ProductReservation> {
        // An insert that finds the row updates it instead, even when maintenance deletes it meanwhile.
        const [saved] = await this.db
            .insert(productReservations)
            .values({ baseId, productId, firstReservedAt: at, reservedAt: at, expiresAt })
            .onConflictDoUpdate({
                target: [productReservations.baseId, productReservations.productId],
                set: {
                    firstReservedAt: sql`case when ${productReservations.expiresAt} > excluded.reserved_at
                        then ${productReservations.firstReservedAt}
                        else excluded.first_reserved_at end`,
                    reservedAt: sql`excluded.reserved_at`,
                    expiresAt: sql`excluded.expires_at`,
                },
            })
            .returning();

        return saved;
    }

    async consumeReservation(baseId: string, productId: string, since: Date): Promise<boolean> {
        const consumed = await this.db
            .delete(productReservations)
            .where(
                and(
                    eq(productReservations.baseId, baseId),
                    eq(productReservations.productId, productId),
                    gte(productReservations.reservedAt, since)
                )
            )
            .returning({ productId: productReservations.productId });

        return consumed.length > 0;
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
