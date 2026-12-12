import type { Receipt } from "@4x-engine/core";

export type ReceiptView = Pick<
    Receipt,
    "provider" | "transactionId" | "productId" | "status" | "amounts" | "items"
> & { grantedAt: string };

export function toReceiptView(receipt: Receipt): ReceiptView {
    return {
        provider: receipt.provider,
        transactionId: receipt.transactionId,
        productId: receipt.productId,
        status: receipt.status,
        amounts: receipt.amounts,
        items: receipt.items,
        grantedAt: receipt.grantedAt.toISOString(),
    };
}
