import type { Amounts } from "../shared/amounts.js";
import type { Receipt, ReceiptKey } from "./receipt.js";

export type ReceiptRefund = { voidedAt: Date; unrecoveredItems: Amounts };

export type ReceiptRepository = {
    find(key: ReceiptKey): Promise<Receipt | null>;
    /** Counts non-voided grants across providers for the colony and requested products. */
    countGrantedByProduct(
        colonyId: string,
        productIds: Array<string>
    ): Promise<ReadonlyMap<string, number>>;
    /** False if the provider transaction already exists; the original receipt is unchanged. */
    insertIfNew(receipt: Receipt): Promise<boolean>;
    /** True only for the first transition from granted to voided. */
    markVoided(key: ReceiptKey, refund: ReceiptRefund): Promise<boolean>;
    hasUnmatchedVoid(key: ReceiptKey): Promise<boolean>;
    recordUnmatchedVoid(key: ReceiptKey, voidedAt: Date): Promise<void>;
    voidCursor(provider: string): Promise<Date | null>;
    /** Records coverage through `through` without moving the cursor backwards. */
    advanceVoidCursor(provider: string, through: Date): Promise<void>;
};
