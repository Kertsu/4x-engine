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
/** A purchase whose payment the store gave back. */
export type VoidedReceipt = {
    transactionId: string;
    voidedAt: Date;
    /** When the store told of it, if it says so by itself; else `voidedAt` stands for it. */
    signedAt?: Date;
};
/** A purchase whose refund the store took back again, as it told at `reversedAt`: it is paid. */
export type ReversedVoid = { transactionId: string; reversedAt: Date };
/** What a store tells of one purchase. The one it told last counts: see toldAt. */
export type StoreNotice = VoidedReceipt | ReversedVoid;

/** A read-only provider lookup. It must not consume or acknowledge a purchase. */
export type ReceiptProvider = {
    /** Returns the provider's purchase identity and binding. Throws `INVALID_RECEIPT` for an invalid purchase. */
    verify(receipt: unknown, accountId: string): Promise<VerifiedReceipt>;
    /**
     * Reads all available voids since the inclusive cursor, or all available history from null. A
     * transaction is in it once, with what happened to it last. It may list some again that were
     * listed before.
     * Null when the provider has no way to ask its store: then nothing was covered, and the
     * cursor stays, so a later way to ask starts from the history the store still has.
     */
    listVoided(since: Date | null): Promise<Array<StoreNotice> | null>;
    /**
     * The same for purchases of the store's test environment, when that has to be asked by itself.
     * It has a cursor of its own, and nothing waits for it, since nobody paid.
     */
    listSandboxVoided?(since: Date | null): Promise<Array<StoreNotice> | null>;
};

export function isReversal(notice: StoreNotice): notice is ReversedVoid {
    return "reversedAt" in notice;
}

/** When the store told of it, which decides between a refund and a reversal of one purchase. */
export function toldAt(notice: StoreNotice): Date {
    return isReversal(notice) ? notice.reversedAt : (notice.signedAt ?? notice.voidedAt);
}

/** One notice for each purchase, the one the store told last; of two at once, the reversal. */
export function latestNotices(notices: ReadonlyArray<StoreNotice>): Array<StoreNotice> {
    const latest = new Map<string, StoreNotice>();
    for (const notice of notices) {
        const known = latest.get(notice.transactionId);
        if (
            !known ||
            toldAt(notice) > toldAt(known) ||
            (isReversal(notice) && toldAt(notice) >= toldAt(known))
        ) {
            latest.set(notice.transactionId, notice);
        }
    }

    return [...latest.values()];
}
