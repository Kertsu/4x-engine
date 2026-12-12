import type { Receipt, ReceiptKey, ReceiptRepository } from "@4x-engine/core";
import { and, eq } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { fromReceiptRow, toReceiptRow } from "../mapper/receipt-mapper.js";
import { receipts } from "../schema.js";

export class PgReceiptRepository implements ReceiptRepository {
    constructor(private readonly db: Executor) {}

    async find(key: ReceiptKey): Promise<Receipt | null> {
        const [row] = await this.db
            .select()
            .from(receipts)
            .where(
                and(
                    eq(receipts.provider, key.provider),
                    eq(receipts.transactionId, key.transactionId)
                )
            );

        return row ? fromReceiptRow(row) : null;
    }

    async insertIfNew(receipt: Receipt): Promise<boolean> {
        const inserted = await this.db
            .insert(receipts)
            .values(toReceiptRow(receipt))
            .onConflictDoNothing({ target: [receipts.provider, receipts.transactionId] })
            .returning({ transactionId: receipts.transactionId });

        return inserted.length > 0;
    }
}
