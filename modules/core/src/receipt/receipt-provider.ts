/** Where a store made a purchase: `sandbox` is its test environment, where nobody pays. */
export type ReceiptEnvironment = "production" | "sandbox";

export type VerifiedReceipt = {
    transactionId: string;
    productId: string;
    accountId: string;
    environment: ReceiptEnvironment;
    /**
     * When the store refunded the purchase, if the receipt itself says so. It is never granted
     * then. One granted before keeps its grant until listVoided reports the refund.
     */
    voidedAt?: Date;
};
export type VoidedReceipt = { transactionId: string; voidedAt: Date };

/** A read-only provider lookup. It must not consume or acknowledge a purchase. */
export type ReceiptProvider = {
    /** Returns the provider's purchase identity and binding. Throws `INVALID_RECEIPT` for an invalid purchase. */
    verify(receipt: unknown, accountId: string): Promise<VerifiedReceipt>;
    /**
     * Reads all available voids since the inclusive cursor, or all available history from null.
     * Null when the provider has no way to ask its store: then nothing was covered, and the
     * cursor stays, so a later way to ask starts from the history the store still has.
     */
    listVoided(since: Date | null): Promise<Array<VoidedReceipt> | null>;
};
