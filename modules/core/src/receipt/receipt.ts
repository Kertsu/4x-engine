import type { Base } from "../base/base.js";
import { isPurchaseLocked } from "../base/purchase-requirements.js";
import { hasStarted } from "../content/available-from.js";
import type { ContentPack, Product } from "../content/content-pack.js";
import { isRetired } from "../content/retired.js";
import type { EventContribution } from "../event/event.js";
import type { QuestContribution } from "../quest/quest.js";
import type { Amounts } from "../shared/amounts.js";
import { heldSlots, type ProductLimitWindow } from "./product-limit.js";
import {
    isReservationActive,
    reservationSecondsOf,
    type ProductReservation,
} from "./product-reservation.js";
import { ReceiptErrors } from "./receipt-errors.js";
import type { ReceiptEnvironment } from "./receipt-provider.js";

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
        /** Whether the player paid (`production`) or tested (`sandbox`), as the provider says. */
        environment: ReceiptEnvironment;
        productId: string;
        accountId: string;
        baseId: string;
        grantedAt: Date;
        /**
         * The moment the grant counts for toward the product's limit: when its reservation was
         * first made, so the period the player tapped Buy in, or `grantedAt` without one.
         */
        countedAt: Date;
        /** No reservation of the base's matched it, so it was granted past the gates. */
        unreserved: boolean;
        voidedAt: Date | null;
        /**
         * What was missing of `items` when the void took them. Not what was missing of the rewards
         * it took back, though a server of an earlier version counted those too.
         */
        unrecoveredItems: Amounts;
        /**
         * When the store told of the refund that was applied last, also once it was reversed. Null
         * without one, or when only a server of the version before has applied one.
         */
        refundToldAt: Date | null;
        /** When the store told of the last reversal the ledger knows, whether goods came back or not. */
        reversedAt: Date | null;
    };

export type ProductEntry = Product & {
    reservationSeconds: number;
    locked: boolean;
    soldOut: boolean;
    /** When the current period of `limitResets` ends; null for a limit for life. */
    limitResetsAt: Date | null;
    /**
     * When the base's active reservation of the product expires, of this period or an earlier
     * one, the last if it holds several; null without one.
     */
    reservedUntil: Date | null;
};

/**
 * Catalog statuses for a settled base at `now`, in pack order and without the products that
 * haven't started yet (see hasStarted), with the window of each product's limit (see
 * productLimitWindow). A product is sold out once the grants that aren't voided of the window
 * and the base's active reservation of its period fill the limit, also when receipts paid
 * without a slot pass it. Neither flag constrains verified receipt grants. Retired products are
 * left out, though a receipt for one still grants.
 */
export function productsOf(
    pack: ContentPack,
    settled: Base,
    grantedByProduct: ReadonlyMap<string, number>,
    reservations: ReadonlyArray<ProductReservation>,
    windows: ReadonlyMap<string, ProductLimitWindow>,
    now: Date
): Array<ProductEntry> {
    const started = pack.products.filter((product) => hasStarted(product, now));
    const products = started.filter((product) => !isRetired(product));
    return products.map((product) => {
        const window = windows.get(product.id) ?? { at: now, period: null };
        const own = reservations.filter(({ productId }) => productId === product.id);
        const held = heldSlots(grantedByProduct.get(product.id) ?? 0, own, window, now);
        const reservedUntil = own
            .filter((reservation) => isReservationActive(reservation, now))
            .reduce<Date | null>(
                (latest, { expiresAt }) => (latest && latest >= expiresAt ? latest : expiresAt),
                null
            );

        return {
            ...product,
            reservationSeconds: reservationSecondsOf(product),
            locked: isPurchaseLocked(pack, settled, product.requires),
            soldOut: product.limit !== undefined && held >= product.limit,
            limitResetsAt: window.period?.endsAt ?? null,
            reservedUntil,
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
