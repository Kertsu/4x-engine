import type { Base } from "../base/base.js";
import { isPurchaseLocked } from "../base/purchase-requirements.js";
import type { ContentPack, Product } from "../content/content-pack.js";
import type { EventContribution } from "../event/event.js";
import type { QuestContribution } from "../quest/quest.js";
import type { Amounts } from "../shared/amounts.js";
import {
    isReservationActive,
    reservationSecondsOf,
    type ProductReservation,
} from "./product-reservation.js";
import { ReceiptErrors } from "./receipt-errors.js";

export type ReceiptKey = { provider: string; transactionId: string };

export type ReceiptGrant = {
    amounts: Amounts;
    debtPaid: Amounts;
    items: Amounts;
    eventPoints: Array<EventContribution>;
    questProgress: Array<QuestContribution>;
};

export type Receipt = ReceiptKey &
    ReceiptGrant & {
        status: "granted" | "voided";
        productId: string;
        accountId: string;
        baseId: string;
        grantedAt: Date;
        /** No reservation of the base's matched it, so it was granted past the gates. */
        unreserved: boolean;
        voidedAt: Date | null;
        unrecoveredItems: Amounts;
    };

export type ProductEntry = Product & {
    reservationSeconds: number;
    locked: boolean;
    soldOut: boolean;
    /** When the base's active reservation of the product expires, or null without one. */
    reservedUntil: Date | null;
};

/**
 * Catalog statuses for a settled base at `now`. A product is sold out once the grants that aren't
 * voided and the base's active reservation fill its limit. Neither flag constrains verified
 * receipt grants.
 */
export function productsOf(
    pack: ContentPack,
    settled: Base,
    grantedByProduct: ReadonlyMap<string, number>,
    reservations: ReadonlyArray<ProductReservation>,
    now: Date
): Array<ProductEntry> {
    return pack.products.map((product) => {
        const reservation = reservations.find(
            (candidate) => candidate.productId === product.id && isReservationActive(candidate, now)
        );
        const held = (grantedByProduct.get(product.id) ?? 0) + (reservation ? 1 : 0);

        return {
            ...product,
            reservationSeconds: reservationSecondsOf(product),
            locked: isPurchaseLocked(pack, settled, product.requires),
            soldOut: product.limit !== undefined && held >= product.limit,
            reservedUntil: reservation?.expiresAt ?? null,
        };
    });
}

/** Throws `UNKNOWN_PRODUCT` for a provider product not configured in the pack. */
export function getProduct(pack: ContentPack, productId: string): Product {
    const product = pack.products.find((candidate) => candidate.id === productId);
    if (!product) {
        throw ReceiptErrors.UNKNOWN_PRODUCT(`unknown product "${productId}"`);
    }

    return product;
}
