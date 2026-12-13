# Store

A pack's optional `store.json` lists the offers a colony can buy. Purchases are decided on the server; the client only asks to buy an offer.

```json
[
    {
        "id": "crate-deal",
        "currency": "beta",
        "price": 100,
        "reward": { "items": { "crate-alpha": 1 } },
        "limit": 2
    },
    {
        "id": "weekend-deal",
        "currency": "alpha",
        "price": 50,
        "reward": { "resources": { "beta": 100 } },
        "availableFrom": "2026-01-03T00:00:00Z",
        "availableUntil": "2026-01-05T00:00:00Z"
    }
]
```

- `currency`: what the offer costs, a resource or an item id. Define premium currencies with [`premium: true`](README.md#resources); a credit store is offers whose currency is an item that events and encounters reward.
- `price`: how much of `currency` one purchase costs, a positive integer.
- `reward`: `{ resources?, items? }`, the same shape as event tier rewards.
- `limit` (optional): how many times one colony may buy the offer. Without it there is no limit.
- `requires` (optional): all prerequisites the colony must meet. `levels` uses quest-style entries (`{ "buildingId": "storehouse", "level": 1 }` or `{ "researchId": "research-a", "level": 1 }`). `vipLevel` is the minimum VIP level and must exist in `vip.json` if set. A one-time VIP offer uses `"requires": { "vipLevel": 1 }` with `"limit": 1`.
- `availableFrom` / `availableUntil` (optional): ISO times bounding when the offer can be bought; the end is exclusive.

Boot fails for a duplicate offer id, a currency that is no resource or item (or is both), unknown reward or prerequisite ids, an invalid VIP level, a price or limit that isn't a positive integer, or an availability that ends before it starts.

## Buying

Buying an offer checks, in order, that it exists (`UNKNOWN_OFFER`), is on sale now (`OFFER_UNAVAILABLE`), that the settled colony meets its prerequisites (`OFFER_LOCKED`), is under its `limit` (`PURCHASE_LIMIT_REACHED`), and can pay (`INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS`). Nothing changes when a check fails. Then it deducts `price` of `currency`, credits `reward` (regular resources up to their storage caps; premium resources and items in full), adds 1 to the colony's count for the offer, and files a `store.purchased` report with id `purchase:<offerId>:<count>` and payload `{ offerId, currency, price, reward }`, where `reward` is what was actually credited.

`GET /colonies/:id/store` lists every offer. `locked` means prerequisites are unmet; `available` also considers sale times and the purchase limit, but not the colony's balance.

The colony keeps `purchases`, `{ offerId: count }`, so a limit holds for good, even after reports are pruned. One purchase buys one offer; there is no count.

A purchase records a `purchase.made` fact at the moment of purchase, so event templates can score it like any other fact (see [Timed events](events.md#facts)). A rule `{ "on": "purchase.made", "where": { "currency": "gems" }, "points": { "per": "price", "points": 1 } }` gives a point per premium unit spent.

If [VIP](vip.md) sets a rate for the purchase's premium currency, the price times that rate is also awarded as permanent VIP points in the same write.

Real-money product rewards are configured separately in [Receipts](receipts.md).
