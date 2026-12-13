export type VerifiedReceipt = { transactionId: string; productId: string; accountId: string };
export type VoidedReceipt = { transactionId: string; voidedAt: Date };

/** A read-only provider lookup. It must not consume or acknowledge a purchase. */
export type ReceiptProvider = {
    /** Returns the provider's purchase identity and binding. Throws `INVALID_RECEIPT` for an invalid purchase. */
    verify(receipt: unknown, accountId: string): Promise<VerifiedReceipt>;
    /** Reads all available voids since the inclusive cursor, or all available history from null. */
    listVoided(since: Date | null): Promise<Array<VoidedReceipt>>;
};
