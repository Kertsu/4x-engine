import type { Receipt, ReceiptKey, ReceiptRefund, ReceiptRepository } from "@4x-engine/core";
import { and, count, eq, inArray, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { fromReceiptRow, toReceiptRow } from "../mapper/receipt-mapper.js";
import { receipts, receiptVoidCursors, unmatchedReceiptVoids } from "../schema.js";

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
        colonyId: string,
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
                    eq(receipts.colonyId, colonyId),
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
}
