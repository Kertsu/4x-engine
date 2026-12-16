import type { Base } from "../base/base.js";
import { isPurchaseLocked } from "../base/purchase-requirements.js";
import type { ContentPack, Product } from "../content/content-pack.js";
import { RESERVATION_MATCH_SECONDS } from "../content/content-schemas.js";
import { CommonErrors } from "../shared/domain-error.js";
import { MS_PER_SECOND } from "../shared/time.js";
import { StoreErrors } from "../store/store-errors.js";

/** How long a reservation holds its slot when the product doesn't say: 15 minutes. */
export const DEFAULT_RESERVATION_SECONDS = 900;

/**
 * How old a reservation may be and still count a receipt as reserved, expired or not, so a slow
 * or pending payment isn't flagged. Measured by the server's clock when the receipt arrives.
 */
export const RESERVATION_MATCH_MS = RESERVATION_MATCH_SECONDS * MS_PER_SECOND;

/**
 * A base's hold on one slot of a product before the player pays. A base has at most one per
 * product: reserving again refreshes it.
 */
export type ProductReservation = {
    baseId: string;
    productId: string;
    /** When this reservation was first made; reserving again while it's active keeps it. */
    firstReservedAt: Date;
    /** When it was last reserved. A receipt matches it for RESERVATION_MATCH_MS from then. */
    reservedAt: Date;
    expiresAt: Date;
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

/** Throws `NOT_FOUND` for a product the pack doesn't have. */
export function getReservableProduct(pack: ContentPack, productId: string): Product {
    const product = pack.products.find((candidate) => candidate.id === productId);
    if (!product) {
        throw CommonErrors.NOT_FOUND(`unknown product "${productId}"`);
    }

    return product;
}

/**
 * Checks that a settled base may reserve `product`, which already has `granted` grants that
 * aren't voided. The base's own reservation doesn't count here: reserving again refreshes it, so
 * it never holds a second slot.
 *
 * Throws `OFFER_LOCKED` for unmet prerequisites and `PURCHASE_LIMIT_REACHED` once the grants fill
 * the product's `limit`.
 */
export function requireReservable(
    pack: ContentPack,
    settled: Base,
    product: Product,
    granted: number
): void {
    if (isPurchaseLocked(pack, settled, product.requires)) {
        throw StoreErrors.OFFER_LOCKED(`product "${product.id}" has unmet prerequisites`);
    }
    if (product.limit !== undefined && granted >= product.limit) {
        throw StoreErrors.PURCHASE_LIMIT_REACHED();
    }
}
