import type { Receipt } from "@4x-engine/core";

import type { receipts } from "../schema.js";

type ReceiptRow = typeof receipts.$inferSelect;

export function toReceiptRow(receipt: Receipt): ReceiptRow {
    return {
        ...receipt,
        questProgress: receipt.questProgress.map((entry) => ({
            ...entry,
            periodStart: entry.periodStart.toISOString(),
        })),
    };
}

export function fromReceiptRow(row: ReceiptRow): Receipt {
    return {
        ...row,
        questProgress: row.questProgress.map((entry) => ({
            ...entry,
            periodStart: new Date(entry.periodStart),
        })),
    };
}
