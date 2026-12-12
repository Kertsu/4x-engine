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
    eventPoints: EventContribution[];
    questProgress: QuestContribution[];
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

/** Throws `UNKNOWN_PRODUCT` for a provider product not configured in the pack. */
export function getProduct(pack: ContentPack, productId: string): Product {
    const product = pack.products.find((candidate) => candidate.id === productId);
    if (!product) {
        throw ReceiptErrors.UNKNOWN_PRODUCT(`unknown product "${productId}"`);
    }

    return product;
}
