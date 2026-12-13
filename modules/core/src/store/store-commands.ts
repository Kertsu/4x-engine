import type { Colony } from "../colony/colony.js";
import { deductItems, deductResources } from "../colony/inventory.js";
import { isPurchaseLocked } from "../colony/purchase-requirements.js";
import { creditRewards } from "../colony/reward.js";
import type { ContentPack, StoreOffer } from "../content/content-pack.js";
import { recordColonyFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import { settle } from "../settle/settle.js";
import { awardVipPurchasePoints } from "../vip/vip-commands.js";
import { StoreErrors } from "./store-errors.js";
import { onSale, remainingPurchases } from "./store.js";

/**
 * Buys one of `offerId` for a colony settled to `now`: deducts its price in its currency, credits
 * its reward (resources up to the storage caps, items in full), counts the purchase, records a
 * `purchase.made` fact at `now`, files a `store.purchased` report and awards configured VIP points.
 *
 * Throws `UNKNOWN_OFFER` for an offer the pack doesn't have, `OFFER_UNAVAILABLE` outside its
 * availability, `OFFER_LOCKED` for unmet prerequisites, `PURCHASE_LIMIT_REACHED` once the colony bought it `limit` times, and
 * `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS` when it can't pay.
 */
export function purchaseOffer(
    pack: ContentPack,
    colony: Colony,
    offerId: string,
    now: Date
): Colony {
    const offer = getOffer(pack, offerId);
    const settled = settle(pack, colony, now);

    if (!onSale(offer, now)) {
        throw StoreErrors.OFFER_UNAVAILABLE(`offer "${offerId}" is not on sale`);
    }
    if (isPurchaseLocked(pack, settled, offer.requires)) {
        throw StoreErrors.OFFER_LOCKED(`offer "${offerId}" has unmet prerequisites`);
    }
    if (remainingPurchases(settled, offer) === 0) {
        throw StoreErrors.PURCHASE_LIMIT_REACHED();
    }

    const price = { [offer.currency]: offer.price };
    const isResource = pack.resources.some((resource) => resource.id === offer.currency);
    const paid = isResource
        ? { ...settled, resources: deductResources(settled.resources, price) }
        : { ...settled, items: deductItems(settled.items, price) };
    const credited = creditRewards(pack, paid, [offer.reward]);
    const count = (paid.purchases[offerId] ?? 0) + 1;
    const counted = { ...credited.colony, purchases: { ...paid.purchases, [offerId]: count } };

    const scored = recordColonyFact(pack, counted, {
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
