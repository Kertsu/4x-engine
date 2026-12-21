import type { Base } from "../base/base.js";
import { deductItems, deductResources } from "../base/inventory.js";
import { isPurchaseLocked } from "../base/purchase-requirements.js";
import { creditRewards } from "../base/reward.js";
import type { ContentPack, StoreOffer } from "../content/content-pack.js";
import { isRetired } from "../content/retired.js";
import { recordBaseFact } from "../fact/record-fact.js";
import { countOnceMore } from "../game-time/period-count.js";
import { fileReport } from "../report/report.js";
import { settle } from "../settle/settle.js";
import { awardVipPurchasePoints } from "../vip/vip-commands.js";
import { StoreErrors } from "./store-errors.js";
import { offerPurchases, onSale, remainingPurchases } from "./store.js";

/**
 * Buys one of `offerId` for a base settled to `now`: deducts its price in its currency, credits
 * its reward (resources up to the storage caps, items in full), counts the purchase for good and
 * in its game period, records a `purchase.made` fact at `now`, files a `store.purchased` report
 * and awards configured VIP points. The report's id has the count for good, so no two are alike.
 *
 * Throws `UNKNOWN_OFFER` for an offer the pack doesn't have, `OFFER_UNAVAILABLE` for a retired
 * offer and outside its availability, `OFFER_LOCKED` for unmet prerequisites,
 * `PURCHASE_LIMIT_REACHED` once the base bought it `limit` times (in the current period with
 * `limitResets`), and `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS` when it can't pay.
 */
export function purchaseOffer(pack: ContentPack, base: Base, offerId: string, now: Date): Base {
    const offer = getOffer(pack, offerId);
    const settled = settle(pack, base, now);

    if (isRetired(offer)) {
        throw StoreErrors.OFFER_UNAVAILABLE(`offer "${offerId}" is retired`);
    }
    if (!onSale(offer, now)) {
        throw StoreErrors.OFFER_UNAVAILABLE(`offer "${offerId}" is not on sale`);
    }
    if (isPurchaseLocked(pack, settled, offer.requires)) {
        throw StoreErrors.OFFER_LOCKED(`offer "${offerId}" has unmet prerequisites`);
    }
    if (remainingPurchases(offer, offerPurchases(pack, settled, offer, now)) === 0) {
        throw StoreErrors.PURCHASE_LIMIT_REACHED();
    }

    const price = { [offer.currency]: offer.price };
    const isResource = pack.resources.some((resource) => resource.id === offer.currency);
    const paid = isResource
        ? { ...settled, resources: deductResources(settled.resources, price) }
        : { ...settled, items: deductItems(settled.items, price) };
    const credited = creditRewards(pack, paid, [offer.reward]);
    const count = (paid.purchases[offerId] ?? 0) + 1;
    const periodCount = countOnceMore(
        pack.time,
        offer.limitResets,
        paid.periodPurchases[offerId],
        now
    );
    const counted = {
        ...credited.base,
        purchases: { ...paid.purchases, [offerId]: count },
        periodPurchases: { ...paid.periodPurchases, [offerId]: periodCount },
    };

    const scored = recordBaseFact(pack, counted, {
        kind: "purchase.made",
        occurredAt: now,
        attributes: { offerId, currency: offer.currency, price: offer.price },
    });

    const purchased = {
        ...scored,
        reports: fileReport(scored.reports, {
            id: `purchase:${offerId}:${count}`,
            type: "store.purchased",
            at: now,
            payload: {
                offerId,
                currency: offer.currency,
                price: offer.price,
                reward: { resources: credited.resources, items: credited.items },
            },
        }),
    };
    return awardVipPurchasePoints(pack, purchased, offer, now);
}

/** Throws `UNKNOWN_OFFER` for an offer the pack doesn't have. */
function getOffer(pack: ContentPack, offerId: string): StoreOffer {
    const offer = pack.store.find((candidate) => candidate.id === offerId);

    if (!offer) {
        throw StoreErrors.UNKNOWN_OFFER(`unknown offer "${offerId}"`);
    }

    return offer;
}
