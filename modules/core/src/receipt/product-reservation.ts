import type { Base } from "../base/base.js";
import { isPurchaseLocked } from "../base/purchase-requirements.js";
import { hasStarted } from "../content/available-from.js";
import type { ContentPack, Product } from "../content/content-pack.js";
import { RESERVATION_MATCH_SECONDS } from "../content/content-schemas.js";
import { isRetired } from "../content/retired.js";
import { CommonErrors } from "../shared/domain-error.js";
import { addSeconds, MS_PER_SECOND } from "../shared/time.js";
import { StoreErrors } from "../store/store-errors.js";
import { isReservationInWindow, type ProductLimitWindow } from "./product-limit.js";

/** How long a reservation holds its slot when the product doesn't say: 15 minutes. */
export const DEFAULT_RESERVATION_SECONDS = 900;

/**
 * How old a reservation may be and still count a receipt as reserved, expired or not, so a slow
 * or pending payment isn't flagged. Measured by the server's clock when the receipt arrives.
 */
export const RESERVATION_MATCH_MS = RESERVATION_MATCH_SECONDS * MS_PER_SECOND;

/**
 * A base's hold on one slot of a product before the player pays. With `limitResets` it holds a
 * slot of the game period it was first made in, and a base has at most one per product and
 * period; for a limit for life, one per product. Reserving again in the period refreshes it.
 */
export type ProductReservation = {
    baseId: string;
    productId: string;
    /**
     * When this reservation was first made, which says its period. Reserving again keeps it: with
     * `limitResets` for the whole period, also once it has expired, and for life while it's active.
     */
    firstReservedAt: Date;
    /** When it was last reserved. A receipt matches it for RESERVATION_MATCH_MS from then. */
    reservedAt: Date;
    expiresAt: Date;
};

/** A reservation to save, and the one it takes the place of, if any. */
export type ReservationChange = {
    reservation: ProductReservation;
    /** The base's reservation that this one refreshes; null for a new one. */
    replaces: ProductReservation | null;
};

export function reservationSecondsOf(product: Product): number {
    return product.reservationSeconds ?? DEFAULT_RESERVATION_SECONDS;
}

/** Whether the reservation still holds its slot at `now`. */
export function isReservationActive(reservation: ProductReservation, now: Date): boolean {
    return reservation.expiresAt > now;
}

/** The earliest `reservedAt` a receipt arriving at `now` can still use. */
export function reservationMatchSince(now: Date): Date {
    return new Date(now.getTime() - RESERVATION_MATCH_MS);
}

/**
 * The base's reservation of `product` once it reserves it at `now`, in the limit's `window`.
 * Reserving again in the period of the newest reservation refreshes that one: `reservedUntil`
 * moves to `reservationSeconds` from now, and when it was first made stays, with `limitResets`
 * also once it has expired, so a reservation stays in its period. For a limit for life it stays
 * only while it's active, as it always did. In a new period it's a new reservation, and the old
 * one keeps its slot of the old period until it expires.
 */
export function reserveProduct(
    product: Product,
    baseId: string,
    reservations: ReadonlyArray<ProductReservation>,
    window: ProductLimitWindow,
    now: Date
): ReservationChange {
    const expiresAt = addSeconds(now, reservationSecondsOf(product));
    const newest = reservations
        .filter((reservation) => reservation.productId === product.id)
        .reduce<ProductReservation | null>(
            (latest, reservation) =>
                latest && latest.firstReservedAt >= reservation.firstReservedAt
                    ? latest
                    : reservation,
            null
        );

    if (newest && isReservationInWindow(newest, window)) {
        const keepsStart = window.period !== null || isReservationActive(newest, now);
        return {
            replaces: newest,
            reservation: {
                ...newest,
                firstReservedAt: keepsStart ? newest.firstReservedAt : now,
                reservedAt: newest.reservedAt > now ? newest.reservedAt : now,
                expiresAt,
            },
        };
    }
    return {
        replaces: null,
        reservation: {
            baseId,
            productId: product.id,
            firstReservedAt: window.at,
            reservedAt: now,
            expiresAt,
        },
    };
}

/**
 * Throws `NOT_FOUND` for a product the pack doesn't have, and `OFFER_UNAVAILABLE` for one it
 * retired (a receipt for it still grants).
 */
export function getReservableProduct(pack: ContentPack, productId: string): Product {
    const product = pack.products.find((candidate) => candidate.id === productId);
    if (!product) {
        throw CommonErrors.NOT_FOUND(`unknown product "${productId}"`);
    }
    if (isRetired(product)) {
        throw StoreErrors.OFFER_UNAVAILABLE(`product "${productId}" is retired`);
    }

    return product;
}

/**
 * Checks that a settled base may reserve `product` at `now`, which already has `granted` grants
 * that aren't voided in the current period of its limit (see countedSince). No reservation counts
 * here: the base's own one of the period is the one that reserving again refreshes, so it never
 * holds a second slot, and one of an earlier period holds a slot of that period.
 *
 * Throws `OFFER_UNAVAILABLE` before the product's `availableFrom`, `OFFER_LOCKED` for unmet
 * prerequisites and `PURCHASE_LIMIT_REACHED` once the grants fill the product's `limit`, or pass
 * it after receipts that came without a slot.
 */
export function requireReservable(
    pack: ContentPack,
    settled: Base,
    product: Product,
    granted: number,
    now: Date
): void {
    if (!hasStarted(product, now)) {
        throw StoreErrors.OFFER_UNAVAILABLE(`product "${product.id}" isn't available yet`);
    }
    if (isPurchaseLocked(pack, settled, product.requires)) {
        throw StoreErrors.OFFER_LOCKED(`product "${product.id}" has unmet prerequisites`);
    }
    if (product.limit !== undefined && granted >= product.limit) {
        throw StoreErrors.PURCHASE_LIMIT_REACHED();
    }
}
