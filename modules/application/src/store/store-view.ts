import type { GamePeriodKind, PurchaseRequirements, StoreEntry } from "@4x-engine/core";

/**
 * One offer as a client sees it; times as ISO strings. The availability times are null when
 * unbounded, and `limitResets` and `limitResetsAt` when the limit holds for good.
 */
export type StoreOfferView = {
    id: string;
    currency: string;
    price: number;
    reward: { resources: Record<string, number>; items: Record<string, number> };
    limit: number | null;
    limitResets: GamePeriodKind | null;
    /** When `purchased` and `remaining` start over: the end of the current game period. */
    limitResetsAt: string | null;
    /** In the current game period with `limitResets`, otherwise ever. */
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
            limitResets: entry.limitResets ?? null,
            limitResetsAt: entry.limitResetsAt?.toISOString() ?? null,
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
