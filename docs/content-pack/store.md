# Store

A pack's optional `store.json` lists the offers a base can buy. Purchases are decided on the server; the client only asks to buy an offer.

```json
[
    {
        "id": "crate-deal",
        "currency": "beta",
        "price": 100,
        "reward": { "items": { "crate-alpha": 1 } },
        "limit": 2,
        "limitResets": "daily"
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
- `limit` (optional): how many times one base may buy the offer. Without it there is no limit.
- `limitResets` (optional): `"daily"`, `"weekly"` or `"monthly"`, so the `limit` holds per [game day, week or month](#limits-that-reset). It needs a `limit`. Without it the limit holds for life.
- `requires` (optional): all prerequisites the base must meet. `levels` lists [requirements](README.md#requirements), such as `{ "buildingId": "storehouse", "level": 1 }`. `vipLevel` is the minimum VIP level and must exist in `vip.json` if set. A one-time VIP offer uses `"requires": { "vipLevel": 1 }` with `"limit": 1`.
- `availableFrom` / `availableUntil` (optional): ISO times with their zone, such as `"2026-01-03T00:00:00Z"` or `"2026-01-03T09:00:00+09:00"`, bounding when the offer can be bought; the start is inclusive and the end exclusive. A time without a zone, or one that doesn't exist, stops the boot. See [patch early, gate by time](versioning.md#patch-early-gate-by-time).

Boot fails for a duplicate offer id, a currency that is no resource or item (or is both), unknown reward or prerequisite ids, an invalid VIP level, a price or limit that isn't a positive integer, a `limitResets` without a `limit` or with another value, or an availability that ends before it starts.

## Buying

Buying an offer checks, in order, that it exists (`UNKNOWN_OFFER`), isn't [retired](versioning.md#retiring-an-entry) and is on sale now (`OFFER_UNAVAILABLE`), that the settled base meets its prerequisites (`OFFER_LOCKED`), is under its `limit` (`PURCHASE_LIMIT_REACHED`), in the current period with `limitResets`, and can pay (`INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS`). Nothing changes when a check fails. Then it deducts `price` of `currency`, credits `reward` (regular resources up to their storage caps; premium resources and items in full), adds 1 to the base's counts for the offer, and files a `store.purchased` report with id `purchase:<offerId>:<count>` and payload `{ offerId, currency, price, reward }`, where `reward` is what was actually credited. `count` is the count for life, also with `limitResets`, so no two reports of a base have the same id.

`GET /bases/:id/store` lists every offer but the retired ones. `locked` means prerequisites are unmet; `available` also considers sale times and the purchase limit, but not the base's balance. `purchased` and `remaining` are for the current period with `limitResets`, and `limitResetsAt` is when that period ends.

The base keeps `purchases`, `{ offerId: count }`, so a limit holds for good, even after reports are pruned, and after the offer is retired. One purchase buys one offer; there is no count.

A purchase records a `purchase.made` fact at the moment of purchase, so event templates can score it like any other fact (see [Timed events](events.md#facts)). A rule `{ "on": "purchase.made", "where": { "currency": "gems" }, "points": { "per": "price", "points": 1 } }` gives a point per premium unit spent.

If [VIP](vip.md) sets a rate for the purchase's premium currency, the price times that rate is also awarded as permanent VIP points in the same write.

Real-money product rewards are configured separately in [Receipts](receipts.md). A product, an offer priced in a premium resource, and an offer priced in anything those sell may sell a [drop item](drops.md) only if players can see its table's chances (see [hidden chances](drops.md#hidden-chances)).

## Limits that reset

With `"limitResets": "daily"`, `"weekly"` or `"monthly"`, the `limit` holds per game day, week or month, as [`time.json`](time.md) sets them. A pack that sells three a day writes `"limit": 3, "limitResets": "daily"`.

- At the very moment a period starts, the count starts from 0. Nothing runs then: the store and the next purchase work it out when they are asked, so `purchased` and `remaining` start over by themselves. Unused purchases don't carry over.
- The time that counts is the purchase's, read after the base's lock, as elsewhere. A purchase that waits for the lock past the start of a period counts in the new one.
- The base keeps, per offer, `{ since, count, lastAt }`: how many times it bought the offer since `since`, normally the start of the period it was bought in, and when it bought it last. It also keeps the count for life in `purchases`, which the report's id uses.
- If another server's clock is a little ahead and has counted a purchase in the next period already, a server that is behind counts in that next period too, and doesn't start from 0 for the period that it still sees. Otherwise a player could buy the limit twice around each reset. A purchase never moves `since` or `lastAt` back.

A [pack update](versioning.md) that adds, changes or removes `limitResets` takes effect at once. The count in the new kind of period is what the base bought since that period began, as far as it is known, and otherwise 0:

| Change                              | Count in the current period                                                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Added (for life to `"daily"`)       | All purchases if the first one was in this period, otherwise 1 if the last one was, otherwise 0.                                                            |
| Removed (`"daily"` to for life)     | Every purchase ever, as for a limit without a reset.                                                                                                        |
| Longer, such as daily to weekly     | The last day's or week's purchases if it began in this period, otherwise 1 if the last purchase was in this period, otherwise 0. Earlier ones aren't known. |
| Shorter, such as weekly to daily    | The week's purchases if the week began today, otherwise 1 if the last purchase was today, otherwise 0.                                                      |
| An offer that leaves and comes back | Its counts stay with the base while it's gone; when it's back, the same rules apply.                                                                        |

The report ids go on from the count for life in every case.
