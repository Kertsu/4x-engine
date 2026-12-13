import type { PurchaseRequirements, StoreEntry } from "@4x-engine/core";

/** One offer as a client sees it; availability times as ISO strings, null when unbounded. */
export type StoreOfferView = {
    id: string;
    currency: string;
    price: number;
    reward: { resources: Record<string, number>; items: Record<string, number> };
    limit: number | null;
    purchased: number;
    remaining: number | null;
    requires: PurchaseRequirements | null;
    locked: boolean;
    availableFrom: string | null;
    availableUntil: string | null;
    available: boolean;
};

export type StoreView = { offers: Array<StoreOfferView> };

export function toStoreView(entries: Array<StoreEntry>): StoreView {
    return {
        offers: entries.map((entry) => ({
            id: entry.id,
            currency: entry.currency,
            price: entry.price,
            reward: entry.reward,
            limit: entry.limit ?? null,
            purchased: entry.purchased,
            remaining: entry.remaining,
            requires: entry.requires ?? null,
            locked: entry.locked,
            availableFrom: entry.availableFrom?.toISOString() ?? null,
            availableUntil: entry.availableUntil?.toISOString() ?? null,
            available: entry.available,
        })),
    };
}
