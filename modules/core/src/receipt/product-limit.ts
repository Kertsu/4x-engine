import type { ContentPack, Product } from "../content/content-pack.js";
import { gamePeriodAt, type GamePeriod } from "../game-time/game-time.js";
import type { ProductReservation } from "./product-reservation.js";

/**
 * When a base's limit of one product counts, and in which game period. The receipts ledger is
 * the record: a grant counts for its `countedAt`, and a reservation for when it was first made.
 */
export type ProductLimitWindow = {
    /**
     * The server's time, or with `limitResets` the latest time the ledger or a reservation of the
     * product holds, if that is later: another server's clock was ahead, and its period counts.
     */
    at: Date;
    /** The game period of the product's `limitResets` that `at` is in; null for a limit for life. */
    period: GamePeriod | null;
};

/** What the ledger and the reservations say about the times of one product of a base. */
export type ProductTimes = {
    /** The base's reservations, of any product; the others are passed over. */
    reservations: ReadonlyArray<ProductReservation>;
    /** The latest `countedAt` of the base's grants of the product that aren't voided. */
    lastCountedAt: Date | null;
};

/**
 * The window of `product`'s limit for a base at `now`, the server's time read after the base's
 * lock. A count never goes back to a period that another server, whose clock is ahead, already
 * began, so a player can't buy the limit twice around a reset.
 */
export function productLimitWindow(
    pack: ContentPack,
    product: Product,
    now: Date,
    { reservations, lastCountedAt }: ProductTimes
): ProductLimitWindow {
    if (!product.limitResets) {
        return { at: now, period: null };
    }

    let at = lastCountedAt && lastCountedAt > now ? lastCountedAt : now;
    for (const reservation of reservations) {
        if (reservation.productId === product.id && reservation.firstReservedAt > at) {
            at = reservation.firstReservedAt;
        }
    }
    return { at, period: gamePeriodAt(product.limitResets, pack.time, at) };
}

/**
 * The earliest `countedAt` of a grant that counts toward the limit in `window`, or null when
 * every grant does. No grant counts later than `window.at`, so the period has no end to check.
 */
export function countedSince(window: ProductLimitWindow): Date | null {
    return window.period?.startsAt ?? null;
}

/** Whether the reservation holds a slot of the window's period: made in it, or any for life. */
export function isReservationInWindow(
    reservation: ProductReservation,
    window: ProductLimitWindow
): boolean {
    return window.period === null || reservation.firstReservedAt >= window.period.startsAt;
}

/**
 * How many of `limit` slots are taken: the grants that aren't voided that count in the window,
 * and 1 more while the base holds an active reservation of its period. A base holds one slot
 * at most until it pays, and a reservation of an earlier period holds a slot of that period.
 */
export function heldSlots(
    granted: number,
    reservations: ReadonlyArray<ProductReservation>,
    window: ProductLimitWindow,
    now: Date
): number {
    const reserved = reservations.some(
        (reservation) => reservation.expiresAt > now && isReservationInWindow(reservation, window)
    );
    return granted + (reserved ? 1 : 0);
}
