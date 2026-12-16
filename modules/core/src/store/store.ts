import type { Base } from "../base/base.js";
import { isPurchaseLocked } from "../base/purchase-requirements.js";
import type { ContentPack, StoreOffer } from "../content/content-pack.js";

/** An offer as a base sees it: how often it bought it, how many more it may, and if on sale. */
export type StoreEntry = StoreOffer & {
    purchased: number;
    /** Purchases left under the offer's limit; null when it has none. */
    remaining: number | null;
    locked: boolean;
    /** Meets prerequisites, on sale at `now`, and under the limit. */
    available: boolean;
};

/** Whether `offer` is on sale at `now`: from `availableFrom` (inclusive) to `availableUntil`. */
export function onSale(offer: StoreOffer, now: Date): boolean {
    return (
        (!offer.availableFrom || now >= offer.availableFrom) &&
        (!offer.availableUntil || now < offer.availableUntil)
    );
}

/** How many more times the base may buy `offer`; null when it has no limit. */
export function remainingPurchases(base: Base, offer: StoreOffer): number | null {
    return offer.limit === undefined
        ? null
        : Math.max(0, offer.limit - (base.purchases[offer.id] ?? 0));
}

/** Every offer in pack order, for a base settled to `now`. */
export function storeOf(pack: ContentPack, settled: Base, now: Date): Array<StoreEntry> {
    return pack.store.map((offer) => {
        const remaining = remainingPurchases(settled, offer);
        const locked = isPurchaseLocked(pack, settled, offer.requires);

        return {
            ...offer,
            purchased: settled.purchases[offer.id] ?? 0,
            remaining,
            locked,
            available: !locked && onSale(offer, now) && remaining !== 0,
        };
    });
}
