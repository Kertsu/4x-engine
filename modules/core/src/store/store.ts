import type { Colony } from "../colony/colony.js";
import type { ContentPack, StoreOffer } from "../content/content-pack.js";

/** An offer as a colony sees it: how often it bought it, how many more it may, and if on sale. */
export type StoreEntry = StoreOffer & {
    purchased: number;
    /** Purchases left under the offer's limit; null when it has none. */
    remaining: number | null;
    /** On sale at `now` and under the limit. */
    available: boolean;
};

/** Whether `offer` is on sale at `now`: from `availableFrom` (inclusive) to `availableUntil`. */
export function onSale(offer: StoreOffer, now: Date): boolean {
    return (
        (!offer.availableFrom || now >= offer.availableFrom) &&
        (!offer.availableUntil || now < offer.availableUntil)
    );
}

/** How many more times the colony may buy `offer`; null when it has no limit. */
export function remainingPurchases(colony: Colony, offer: StoreOffer): number | null {
    return offer.limit === undefined
        ? null
        : Math.max(0, offer.limit - (colony.purchases[offer.id] ?? 0));
}

/** Every offer in the pack, in pack order, as the colony sees it at `now`. */
export function storeOf(pack: ContentPack, colony: Colony, now: Date): StoreEntry[] {
    return pack.store.map((offer) => {
        const remaining = remainingPurchases(colony, offer);

        return {
            ...offer,
            purchased: colony.purchases[offer.id] ?? 0,
            remaining,
            available: onSale(offer, now) && remaining !== 0,
        };
    });
}
