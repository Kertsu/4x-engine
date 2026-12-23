/** Where a store made a purchase: `sandbox` is its test environment, where nobody pays. */
export type ReceiptEnvironment = "production" | "sandbox";

export type VerifiedReceipt = {
    transactionId: string;
    productId: string;
    accountId: string;
    environment: ReceiptEnvironment;
};
export type VoidedReceipt = { transactionId: string; voidedAt: Date };

/** A read-only provider lookup. It must not consume or acknowledge a purchase. */
export type ReceiptProvider = {
    /** Returns the provider's purchase identity and binding. Throws `INVALID_RECEIPT` for an invalid purchase. */
    verify(receipt: unknown, accountId: string): Promise<VerifiedReceipt>;
    /** Reads all available voids since the inclusive cursor, or all available history from null. */
    listVoided(since: Date | null): Promise<Array<VoidedReceipt>>;
};
