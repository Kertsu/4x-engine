import type { Base } from "../base/base.js";
import { isPurchaseLocked } from "../base/purchase-requirements.js";
import { hasStarted } from "../content/available-from.js";
import type { ContentPack, StoreOffer } from "../content/content-pack.js";
import { isRetired } from "../content/retired.js";
import { periodCountAt } from "../game-time/period-count.js";

/** How often a base bought an offer as its limit counts, and when that count starts again. */
export type OfferPurchases = {
    /** In the current game period of the offer's `limitResets`, or ever without one. */
    purchased: number;
    /** When the current period ends and `purchased` starts from 0; null without `limitResets`. */
    resetsAt: Date | null;
};

/** An offer as a base sees it: how often it bought it, how many more it may, and if on sale. */
export type StoreEntry = StoreOffer & {
    /** In the current game period with `limitResets`, or ever without it. */
    purchased: number;
    /** Purchases left under the offer's limit; null when it has none. */
    remaining: number | null;
    /** When the current game period ends; null without `limitResets`. */
    limitResetsAt: Date | null;
    locked: boolean;
    /** Meets prerequisites, on sale at `now`, and under the limit. */
    available: boolean;
};

/** Whether `offer` is on sale at `now`: from `availableFrom` (inclusive) to `availableUntil`. */
export function onSale(offer: StoreOffer, now: Date): boolean {
    return hasStarted(offer, now) && (!offer.availableUntil || now < offer.availableUntil);
}

/**
 * How often the base bought `offer` as its limit counts at `now`: in the current game period of
 * its `limitResets` (see periodCountAt), or ever without one.
 */
export function offerPurchases(
    pack: ContentPack,
    base: Base,
    offer: StoreOffer,
    now: Date
): OfferPurchases {
    if (!offer.limitResets) {
        return { purchased: base.purchases[offer.id] ?? 0, resetsAt: null };
    }

    const { period, count } = periodCountAt(
        pack.time,
        offer.limitResets,
        base.periodPurchases[offer.id],
        now
    );
    return { purchased: count, resetsAt: period.endsAt };
}

/** How many more times the base may buy `offer` at `now`; null when it has no limit. */
export function remainingPurchases(
    offer: StoreOffer,
    { purchased }: OfferPurchases
): number | null {
    return offer.limit === undefined ? null : Math.max(0, offer.limit - purchased);
}

/** Every offer in pack order but the retired ones, for a base settled to `now`. */
export function storeOf(pack: ContentPack, settled: Base, now: Date): Array<StoreEntry> {
    const offers = pack.store.filter((offer) => !isRetired(offer));
    return offers.map((offer) => {
        const purchases = offerPurchases(pack, settled, offer, now);
        const remaining = remainingPurchases(offer, purchases);
        const locked = isPurchaseLocked(pack, settled, offer.requires);

        return {
            ...offer,
            purchased: purchases.purchased,
            remaining,
            limitResetsAt: purchases.resetsAt,
            locked,
            available: !locked && onSale(offer, now) && remaining !== 0,
        };
    });
}
