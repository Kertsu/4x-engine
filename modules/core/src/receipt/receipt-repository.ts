import type { Amounts } from "../shared/amounts.js";
import type { ProductReservation } from "./product-reservation.js";
import type { Receipt, ReceiptKey } from "./receipt.js";

export type ReceiptRefund = { voidedAt: Date; unrecoveredItems: Amounts };

export type ReceiptRepository = {
    find(key: ReceiptKey): Promise<Receipt | null>;
    /** Counts non-voided grants across providers for the base and requested products. */
    countGrantedByProduct(
        baseId: string,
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
    /** The base's reservations, active or expired, that maintenance hasn't deleted yet. */
    reservationsOf(baseId: string): Promise<Array<ProductReservation>>;
    /**
     * Makes the base's reservation of the product at `at`, or refreshes the one it has: then it
     * keeps `firstReservedAt` if that one was still active at `at`. Call it under the base's lock.
     */
    reserve(
        reservation: Pick<ProductReservation, "baseId" | "productId" | "expiresAt"> & { at: Date }
    ): Promise<ProductReservation>;
    /**
     * Deletes the base's reservation of the product if it was reserved at or after `since`,
     * expired or not. True when there was one, so each reservation serves one receipt.
     */
    consumeReservation(baseId: string, productId: string, since: Date): Promise<boolean>;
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
