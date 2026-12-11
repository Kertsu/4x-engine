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

- `currency`: what the offer costs, a resource or an item id. A premium currency is a resource like any other (give it a large `baseStorage` and a `starting` of 0); a credit store is offers whose currency is an item that events and encounters reward.
- `price`: how much of `currency` one purchase costs, a positive integer.
- `reward`: `{ resources?, items? }`, the same shape as event tier rewards.
- `limit` (optional): how many times one colony may buy the offer. Without it there is no limit.
- `availableFrom` / `availableUntil` (optional): ISO times bounding when the offer can be bought; the end is exclusive.

Boot fails for a duplicate offer id, a currency that is no resource or item (or is both), unknown ids in a reward, a price or limit that isn't a positive integer, or an availability that ends before it starts.
