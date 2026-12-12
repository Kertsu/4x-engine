# Receipts

Optional `products.json` maps verified store products to colony rewards. Use the exact product id reported by the store, and use the same id across stores.

```json
[
    {
        "id": "starter.pack",
        "reward": { "resources": { "gems": 500 }, "items": { "speedup-1m": 2 } }
    }
]
```

Product ids are nonempty and unique. Rewards have the same shape as [store offers](store.md): `resources` and/or `items` with known ids and positive integer quantities. Invalid products stop boot. Without this file, no receipt products are configured.

Product grants credit ordinary resources up to storage caps, and [premium resources](README.md#resources) and items in full. The `receipt.granted` fact has `provider`, `productId` and `amounts` (resources actually credited). Event and count-quest rules can score once per grant or count `amounts.<resourceId>`; amounts not credited count as zero.

The receipt ledger is keyed by `(provider, transactionId)`. A `granted` row records the owner, colony, product, grant time, exact resource and item credits, points added to each event window (personal, alliance and group), and points added to each quest period by step. It does not store the raw receipt.
