import type { Amounts } from "../shared/amounts.js";
import type { ProductReservation, ReservationChange } from "./product-reservation.js";
import type { Receipt, ReceiptKey } from "./receipt.js";

export type ReceiptRefund = { voidedAt: Date; unrecoveredItems: Amounts };

/** How far a store's refunds were read. */
export type VoidCursor = {
    /** Where the next question starts: before the first refund that was left for later. */
    through: Date;
    /**
     * How many of the store's answers were used, so that each one changes the cursor, also one
     * that leaves `through` where it was. A server of the version before doesn't count its own.
     */
    answers: number;
    /**
     * The engine has every refund up to then that the store told of, but for those of
     * `leftTransactionIds`. Null when only a server of the version before has read them.
     */
    readThrough: Date | null;
    /** The purchases whose refund was left for later. One may have been applied since. */
    leftTransactionIds: ReadonlyArray<string>;
};

export type ReceiptRepository = {
    find(key: ReceiptKey): Promise<Receipt | null>;
    /**
     * Counts the base's grants that aren't voided, across providers, for each product whose
     * `countedAt` is at or after its `since`, or all of them for a null `since`.
     */
    countGranted(
        baseId: string,
        products: ReadonlyArray<{ productId: string; since: Date | null }>
    ): Promise<ReadonlyMap<string, number>>;
    /** The latest `countedAt` of the base's grants that aren't voided, by product; none without. */
    lastCountedAt(
        baseId: string,
        productIds: ReadonlyArray<string>
    ): Promise<ReadonlyMap<string, Date>>;
    /** False if the provider transaction already exists; the original receipt is unchanged. */
    insertIfNew(receipt: Receipt): Promise<boolean>;
    /** True only for the first transition from granted to voided. */
    markVoided(key: ReceiptKey, refund: ReceiptRefund): Promise<boolean>;
    /** Which of these transactions are voided already, whether or not they were ever granted. */
    voidedAmong(
        provider: string,
        transactionIds: ReadonlyArray<string>
    ): Promise<ReadonlySet<string>>;
    hasUnmatchedVoid(key: ReceiptKey): Promise<boolean>;
    recordUnmatchedVoid(key: ReceiptKey, voidedAt: Date): Promise<void>;
    /** Forgets a void of a purchase that was never granted, so that it can be. */
    forgetUnmatchedVoid(key: ReceiptKey): Promise<void>;
    /** `poll` is the provider, or a name of its own for the provider's test environment. */
    voidCursor(poll: string): Promise<VoidCursor | null>;
    /**
     * Records that an answer was used which covers all up to `readThrough`, but for the refunds it
     * `left`, before the first of which the next question starts. Moves neither time backwards.
     * False, and nothing changes, when the saved cursor isn't `from` any more. Holds the cursor
     * until the transaction ends.
     */
    advanceVoidCursor(
        poll: string,
        from: VoidCursor | null,
        readThrough: Date,
        left?: Pick<VoidCursor, "through" | "leftTransactionIds">
    ): Promise<boolean>;
    /** Adds refunds to those left for later, until the next answer is used. */
    addLeftRefunds(poll: string, transactionIds: ReadonlyArray<string>): Promise<void>;
    /**
     * The base's reservations, active or expired, that maintenance hasn't deleted yet, by when
     * they were first made.
     */
    reservationsOf(baseId: string): Promise<Array<ProductReservation>>;
    /**
     * The base's reservations of the product, locked until the transaction ends, so maintenance
     * passes over them. One that maintenance deletes meanwhile is waited for and left out.
     */
    lockReservations(baseId: string, productId: string): Promise<Array<ProductReservation>>;
    /** Saves a reservation that lockReservations led to. Call it under the base's lock. */
    saveReservation(change: ReservationChange): Promise<void>;
    /**
     * Deletes and returns the base's oldest reservation of the product, by when it was first
     * made, of those reserved at or after `since`, expired or not; null without one. So each
     * reservation serves one receipt.
     */
    consumeReservation(
        baseId: string,
        productId: string,
        since: Date
    ): Promise<ProductReservation | null>;
    /**
     * Deletes up to `limit` reservations reserved before `reservedBefore` that expired before
     * `expiredBefore`, passing over any that another transaction holds. Returns how many went.
     */
    pruneReservations(cut: {
        reservedBefore: Date;
        expiredBefore: Date;
        limit: number;
    }): Promise<number>;
};
