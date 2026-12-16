# Receipts

Optional `products.json` maps verified store products to base rewards. Use the exact product id reported by the store, and use the same id across stores.

```json
[
    {
        "id": "starter.pack",
        "reward": { "resources": { "gems": 500 }, "items": { "speedup-1m": 2 } }
    }
]
```

Product ids are nonempty and unique. Rewards have the same shape as [store offers](store.md): `resources` and/or `items` with known ids and positive integer quantities. Invalid products stop boot. Without this file, no receipt products are configured.

Products may also set the same `requires` as [store offers](store.md), a positive integer `limit`, and `reservationSeconds`, how long a [reservation](#reservations) of the product holds its slot before the player pays: a positive integer of at most 604800 (7 days, as long as a receipt can still use the reservation), default 900. A larger value stops the boot. The owner-only `GET /bases/:id/products` lists products in pack order with `reservationSeconds`, `locked` (unmet prerequisites), `soldOut` (the base's grants that aren't voided and its active reservation of the product reach its limit) and `reservedUntil` (when the base's active reservation expires, or null). Grants from all providers count; replays do not count again. With no limit, `soldOut` is false. Clients should hide or disable locked products, and sold-out products whose `reservedUntil` is null or past. A sold-out product with a `reservedUntil` still to come holds the base's own last slot: keep it available until then, so the player can finish the purchase they reserved it for. The receipt grant never checks either flag, since the player already paid. Display badges are client data.

## Reservations

Reserve a product before opening the store's purchase flow: `POST /bases/:id/products/:productId/reserve` with the player's bearer token and an [`Idempotency-Key`](../getting-started.md#sending-a-request-twice). Every product can be reserved, also one without `requires` or `limit`, so clients have one flow for all of them. The server locks and settles the base, then checks:

1. the product exists (404 `NOT_FOUND`);
2. the base meets its `requires` (403 `OFFER_LOCKED`);
3. the base's grants that aren't voided are fewer than its `limit` (409 `PURCHASE_LIMIT_REACHED`).

It answers `{ productId, reservedUntil }`. A base has at most one reservation of a product. Reserving it again while it's active refreshes it: `reservedUntil` moves to `reservationSeconds` from now, and the reservation keeps when it was first made, so a player who cancels and retries is never locked out and never holds two slots. Once expired, a reservation holds nothing, and reserving again starts a new one. Times are the server's, read after the base's lock. The same `Idempotency-Key` sent again gets the first answer, also once that `reservedUntil` has passed: the repeat doesn't refresh anything, so send a new key to reserve again.

A receipt for the product uses the base's reservation if it was last reserved at most 7 days before the receipt arrives, active or expired, so a slow or pending payment isn't flagged. It deletes it, so one reservation serves one receipt: of two receipts for one reservation, the first to get the base's lock uses it. A receipt without one is still granted, since the player paid, and its ledger row is marked `unreserved` for review. Nothing tells the player. The 7 days are counted by the server's clock when the receipt arrives; the store's purchase time isn't read, so a purchase made more than 7 days ago that arrives now only matches a reservation made since. A replay changes nothing, also its flag.

Maintenance deletes a reservation once it has expired and was last reserved more than 7 days and the [margin](pruning.md#product-reservations) ago.

Product resource grants pay debt before filling storage; [premium resources](README.md#resources) have no cap. Items grant in full. The `receipt.granted` fact has `provider`, `productId` and `amounts` (what reached the spendable balance). Event and count-quest rules can score once per grant or count `amounts.<resourceId>`; amounts not credited count as zero.

The receipt ledger is keyed by `(provider, transactionId)`. A `granted` row records the owner, base, product, grant time, whether it was `unreserved`, exact resource and item credits, debt paid, points added to each event window (personal, alliance and world), and points added to each quest period by step. It does not store the raw receipt.

## Submitting a receipt

Send `POST /bases/:id/receipts` with `{ provider, receipt }` and the player's bearer token. The provider verifies the opaque receipt and returns its transaction id, product id and account UUID. A binding that does not match the caller is rejected. The receipt is bound to the account, and its product goes only to the base in the route: an account with a base in several [worlds](worlds.md#home-world) picks which one gets it.

The server saves the base and receipt together. A verified resend from the same owner returns the saved `grantedAt` and credits, without granting or scoring again. The status is `granted`, or `voided` if the grant has been refunded. A void seen before any grant rejects a later submission with `RECEIPT_VOIDED`. An unknown product does not record a receipt; resend after fixing the pack. The client may consume or acknowledge a `granted` purchase through its store; resend pending purchases on restart. The server does not acknowledge them.

## Google Play

Configure the [Google Play provider](../getting-started.md#setup). Sell consumable one-time products with multi-quantity purchases disabled. The engine grants one reward per Play `orderId` and rejects purchases without an order ID.

1. When launching Play Billing, pass the signed-in player's exact engine `accountId` to `setObfuscatedAccountId`. The server checks the `obfuscatedExternalAccountId` on the purchase; an absent or different account is rejected.
2. When Play reports `PURCHASED`, submit the product ID and purchase token with the player's bearer token:

    ```json
    {
        "provider": "google-play",
        "receipt": { "productId": "starter.pack", "purchaseToken": "<Play purchase token>" }
    }
    ```

3. Call Play Billing's `consumeAsync` with the token only after an HTTP 200 from the engine. The server only reads Play purchases; it never consumes or acknowledges them.
4. On launch, use `queryPurchasesAsync` for one-time products and resend purchased, unconsumed tokens before consuming them. Wait for purchases still in Play's `PENDING` state to become `PURCHASED`.

## Refunds

Maintenance polls each enabled provider's `listVoided(since)` before finalising event windows. It starts from the provider's available history, then resumes from an inclusive cursor saved per provider. A failed poll or refund does not advance that provider's cursor, so a refund that stopped at a [time limit](../getting-started.md#busy-server) is polled again by the next pass. Voids are idempotent, including when several passes run at once. There are no webhooks.

Play exposes 30 days of void history. Poll regularly; an older cursor can only recover voids Play still returns. Play applies the cursor to when it detected the void, so a returned void's actual timestamp can be earlier than the cursor.

Reconciliation marks the receipt `voided` and recovers its saved credits, not the product's current reward. It takes what is held, adds any resource shortfall to `debt`, and retains a count of items it could not recover. Items are fungible; used items and their effects are not undone. A resource credit that repaid existing debt is recoverable too. The payer's account refund count increments once per voided grant, not for unmatched voids or payouts recovered from other alliance members.

The same transaction subtracts the receipt's saved event and quest contributions from [unfinalised windows](events.md#leaderboards-and-finalisation) and [current quest periods](quests.md#progress-and-claims). It recovers rewards that no longer qualify when their original credits were saved. Finalised event scores and rewards are unchanged. The `receipt.voided { productId }` fact lands when the engine reconciles the void, after recovery.

## Fake provider

With `RECEIPTS_FAKE=1`, a local client can send:

```json
{
    "provider": "fake",
    "receipt": { "transactionId": "test-1", "productId": "starter.pack" }
}
```

Include an optional `accountId` inside `receipt` to test binding; otherwise the fake adapter uses the caller's UUID. The fake provider trusts this payload and is for development and tests only. A test can pass a `FakeReceiptProvider` instance to `createApp`, call `provider.void(transactionId, voidedAt)`, and run maintenance. Its staged voids are in memory; the ledger and cursor persist.
