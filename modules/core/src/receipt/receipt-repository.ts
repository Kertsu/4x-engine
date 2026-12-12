import type { Receipt, ReceiptKey } from "./receipt.js";

export type ReceiptRepository = {
    find(key: ReceiptKey): Promise<Receipt | null>;
    /** False if the provider transaction already exists; the original receipt is unchanged. */
    insertIfNew(receipt: Receipt): Promise<boolean>;
};
