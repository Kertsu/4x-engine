import type { Colony } from "../colony/colony.js";
import { isPurchaseLocked } from "../colony/purchase-requirements.js";
import type { ContentPack, Product } from "../content/content-pack.js";
import type { EventContribution } from "../event/event.js";
import type { QuestContribution } from "../quest/quest.js";
import type { Amounts } from "../shared/amounts.js";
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
        colonyId: string;
        grantedAt: Date;
        voidedAt: Date | null;
        unrecoveredItems: Amounts;
    };

export type ProductEntry = Product & { locked: boolean; soldOut: boolean };

/** Catalog statuses for a settled colony. Neither flag constrains verified receipt grants. */
export function productsOf(
    pack: ContentPack,
    settled: Colony,
    grantedByProduct: ReadonlyMap<string, number>
): Array<ProductEntry> {
    return pack.products.map((product) => ({
        ...product,
        locked: isPurchaseLocked(pack, settled, product.requires),
        soldOut:
            product.limit !== undefined && (grantedByProduct.get(product.id) ?? 0) >= product.limit,
    }));
}

/** Throws `UNKNOWN_PRODUCT` for a provider product not configured in the pack. */
export function getProduct(pack: ContentPack, productId: string): Product {
    const product = pack.products.find((candidate) => candidate.id === productId);
    if (!product) {
        throw ReceiptErrors.UNKNOWN_PRODUCT(`unknown product "${productId}"`);
    }

    return product;
}
