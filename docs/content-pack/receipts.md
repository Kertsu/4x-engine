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

Product resource grants pay debt before filling storage; [premium resources](README.md#resources) have no cap. Items grant in full. The `receipt.granted` fact has `provider`, `productId` and `amounts` (what reached the spendable balance). Event and count-quest rules can score once per grant or count `amounts.<resourceId>`; amounts not credited count as zero.

The receipt ledger is keyed by `(provider, transactionId)`. A `granted` row records the owner, colony, product, grant time, exact resource and item credits, debt paid, points added to each event window (personal, alliance and group), and points added to each quest period by step. It does not store the raw receipt.

## Submitting a receipt

Send `POST /colonies/:id/receipts` with `{ provider, receipt }` and the player's bearer token. The provider verifies the opaque receipt and returns its transaction id, product id and account UUID. A binding that does not match the caller is rejected.

The server saves the colony and receipt together. A verified resend from the same owner returns the original `granted` response, including its `grantedAt` and credits, without granting or scoring again. An unknown product does not record a receipt; resend after fixing the pack. The client may consume or acknowledge the purchase through its store after `200`; resend pending purchases on restart. The server does not acknowledge them.

## Fake provider

With `RECEIPTS_FAKE=1`, a local client can send:

```json
{
    "provider": "fake",
    "receipt": { "transactionId": "test-1", "productId": "starter.pack" }
}
```

Include an optional `accountId` inside `receipt` to test binding; otherwise the fake adapter uses the caller's UUID. The fake provider trusts this payload and is for development and tests only. No real store adapter or refund processing is enabled in this slice.
