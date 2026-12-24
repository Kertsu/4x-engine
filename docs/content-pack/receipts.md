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

Products may also set the same `requires` as [store offers](store.md), a positive integer `limit`, `limitResets` and `reservationSeconds`. `limitResets` is `"daily"`, `"weekly"` or `"monthly"`, so the `limit` holds per [game day, week or month](#limits-that-reset); it needs a `limit`, and without it the limit holds for life. `reservationSeconds` is how long a [reservation](#reservations) of the product holds its slot before the player pays: a positive integer of at most 604800 (7 days, as long as a receipt can still use the reservation), default 900. A larger value, or a `limitResets` without a `limit` or with another value, stops the boot. A product may also wait for its time with [`availableFrom`](#not-yet-available).

The owner-only `GET /bases/:id/products` lists products in pack order, but for those [not yet available](#not-yet-available), with `reservationSeconds`, `availableFrom`, `limitResets`, `limitResetsAt` (when the current period ends, or null for a limit for life), `locked` (unmet prerequisites), `soldOut` (the base's grants that aren't voided of the current period and its active reservation of that period reach its limit) and `reservedUntil` (when the base's active reservation expires, of the current period or an earlier one, the last if it holds several, or null). Grants from all providers count; replays do not count again. With no limit, `soldOut` is false. Clients should hide or disable locked products, and sold-out products whose `reservedUntil` is null or past. A sold-out product with a `reservedUntil` still to come holds a slot the base reserved: keep it available until then, so the player can finish the purchase they reserved it for. The receipt grant never checks either flag, since the player already paid. Display badges are client data.

A retired product is left out of `GET /bases/:id/products` and can't be reserved, but a verified [receipt](#submitting-a-receipt) for it still grants its `reward`: the player paid. That holds also before its `availableFrom`: a retired product that hasn't started is left out, and reserving it gets the same `OFFER_UNAVAILABLE`.

## Reservations

Reserve a product before opening the store's purchase flow: `POST /bases/:id/products/:productId/reserve` with the player's bearer token and an [`Idempotency-Key`](../getting-started.md#sending-a-request-twice). Every product can be reserved, also one without `requires` or `limit`, so clients have one flow for all of them. The server locks and settles the base, then checks:

1. the product exists (404 `NOT_FOUND`) and isn't [retired](versioning.md#retiring-an-entry) (409 `OFFER_UNAVAILABLE`);
2. its [`availableFrom`](#not-yet-available), if it has one, has come (409 `OFFER_UNAVAILABLE`);
3. the base meets its `requires` (403 `OFFER_LOCKED`);
4. the base's grants that aren't voided are fewer than its `limit`, in the current period with `limitResets` (409 `PURCHASE_LIMIT_REACHED`). The base's reservations don't count here: its own one of the period is the one this refreshes.

It answers `{ productId, reservedUntil }`. For a limit for life, a base has at most one reservation of a product. Reserving it again while it's active refreshes it: `reservedUntil` moves to `reservationSeconds` from now, and the reservation keeps when it was first made, so a player who cancels and retries is never locked out and never holds two slots. Once expired, a reservation holds nothing, and reserving again starts a new one. Times are the server's, read after the base's lock. The same `Idempotency-Key` sent again gets the first answer, also once that `reservedUntil` has passed: the repeat doesn't refresh anything, so send a new key to reserve again.

With `limitResets`, a reservation belongs to the period it was first made in, and a base has at most one per product and period. Reserving again in that period refreshes it in the same way, also once it has expired, and it keeps when it was first made. In a new period, reserving makes a new one; the old one keeps a slot of its own period until it expires, and none of the new one.

A receipt for the product uses the base's oldest reservation of it, by when it was first made, that was last reserved at most 7 days before the receipt arrives, active or expired, so a slow or pending payment isn't flagged. It deletes it, so one reservation serves one receipt: of two receipts for one reservation, the first to get the base's lock uses it. A receipt without one is still granted, since the player paid, and its ledger row is marked `unreserved` for review. Nothing tells the player. The 7 days are counted by the server's clock when the receipt arrives; the store's purchase time isn't read, so a purchase made more than 7 days ago that arrives now only matches a reservation made since. A replay changes nothing, also its flag.

Maintenance deletes a reservation once it has expired and was last reserved more than 7 days and the [margin](pruning.md#product-reservations) ago, so never one that a receipt can still use, of any period.

## Not yet available

A product may set `availableFrom`, an instant written as an ISO time with its zone, such as `"2026-03-01T00:00:00Z"` or `"2026-03-01T09:00:00+09:00"`, so a pack can be deployed before a launch ([patch early, gate by time](versioning.md#patch-early-gate-by-time)). A time without a zone, or one that doesn't exist, stops the boot, as for [store offers](store.md). Until that instant, by the server's clock, the product hasn't started:

- `GET /bases/:id/products` leaves it out. From the instant itself on it is listed, with its `availableFrom`.
- Reserving it is refused with 409 `OFFER_UNAVAILABLE`. The time is the server's, read after the base's lock, so a reserve that waits for the lock across the instant goes by the time after it.
- **A verified receipt for it still grants**, also before the instant: the player paid, such as when a store started selling it early or a test purchase came through. It counts toward its limit and scores in events and quests like any other grant; without a reservation it is `unreserved`, as always. The engine has no store webhooks; [refunds](#refunds) are polled where the store can be asked, and treat it like any other grant.

Clients get `products.json` with `availableFrom` as the pack writes it, unless the pack keeps the file [server-only](versioning.md#serving-the-pack-to-clients), so an app can show a countdown. A product that must stay secret until its launch stays out of the pack until then.

## Limits that reset

With `"limitResets": "daily"`, `"weekly"` or `"monthly"`, a product's `limit` holds per game day, week or month, as [`time.json`](time.md) sets them. A pack that sells one starter pack a day writes `"limit": 1, "limitResets": "daily"`.

- **A purchase counts for the period in which the player tapped Buy:** the one its reservation was first made in, not the one the payment finished in. Some payments take days. The ledger row keeps this time as `countedAt`, next to `grantedAt`.
- **The doubt goes in the player's favour.** A receipt uses the oldest reservation it can, so a player who cancelled yesterday's payment and pays today pays for yesterday's slot, and today's stays free.
- A receipt without a reservation, also one whose reservation is older than 7 days, counts for the period in which the engine received it. A paid purchase is never refused, so a period can hold more grants than the limit. The product is then sold out, and reserving is refused, until the period ends.
- The limit counts the period's grants that aren't voided, and 1 while the base holds an active reservation of that period. A reservation made at 23:59 that is still active at 00:01 holds a slot of the old day only.
- At the very moment a period starts, the count starts from 0. Nothing runs then; the next read works it out from the ledger. A slot without a reservation doesn't carry over. A reserved one does, for up to 7 days after the reservation was last reserved: a daily product reserved on 8 days in a row and paid 8 times on the last of them counts once for each of those days, since each payment uses the oldest reservation left. Only a payment beyond those is `unreserved`.
- **A refund frees a slot in the period the purchase counted for.** A refund of yesterday's purchase frees nothing today, also when the payment finished today. A void that arrives before the grant refuses the receipt (`RECEIPT_VOIDED`), and its reservation keeps its slot until it expires.
- **Server clocks differ.** The time that counts is the server's, read after the base's lock. If another server's clock is a little ahead and has counted a grant or made a reservation of the product in the next period already, a server that is behind works in that next period too: it refreshes that reservation, counts a receipt without one there, and checks a reserve against that period's grants. So a player can't buy the limit twice around a reset, and one purchase never takes a slot in two periods. When nothing in the ledger or the reservations says that the next period has begun, a server that is behind still works in the old one: a receipt it takes without a reservation counts for the old day, and the new day keeps its slot. The difference is as large as the clocks' at most.

A [pack update](versioning.md) that changes `limitResets`, `limit` or `time.json` takes effect at once. The ledger keeps when each grant counts, so the count in the new kind of period is exact:

| Change                                     | Count in the current period                                                                           |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Added (for life to `"daily"`)              | The grants that count for today.                                                                      |
| Removed (`"daily"` to for life)            | Every grant ever.                                                                                     |
| Longer, such as daily to weekly            | All grants that count for this week, also from days before the update.                                |
| Shorter, such as weekly to daily           | The grants that count for today.                                                                      |
| `limit` raised or lowered                  | The same grants against the new limit. Above it, the product is sold out until the period ends.       |
| Another `dayStartsAtHourUtc` or week start | The grants whose `countedAt` falls in the period by the new times.                                    |
| A product that leaves and comes back       | Its grants and reservations stay with the base while it's gone; when it's back, the same rules apply. |

A reservation belongs to the period of the new kind that it was first made in, so a reservation of a limit for life that becomes daily holds a slot of the day it was first made in. A receipt that uses it counts for that day. Reservations made before the change can still be paid for 7 days, each counting for its own period of the new kind, so a period can pass the new limit that way without an `unreserved` receipt: three daily reservations left over when the product becomes weekly with a limit of 1 are three reserved grants in one week.

Product resource grants pay debt before filling storage; [premium resources](README.md#resources) have no cap. Items grant in full. The `receipt.granted` fact has `provider`, `productId` and `amounts` (what reached the spendable balance). Event and count-quest rules can score once per grant or count `amounts.<resourceId>`; amounts not credited count as zero.

The receipt ledger is keyed by `(provider, transactionId)`. A `granted` row records the owner, base, product, grant time, the time it counts for toward the product's limit (`countedAt`), whether it was `unreserved`, exact resource and item credits, debt paid, points added to each event window (personal, alliance and world), and points added to each quest period by step. It also records the `environment` the provider reported: `production` for a paid purchase, `sandbox` for a test one. A Google Play purchase is `sandbox` when a license tester of the game made it (`purchaseType` 0 in [Google's answer](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products)), and `production` otherwise, also with a promo code or for a video ad; those of the [fake provider](#fake-provider) are `sandbox`, unless the receipt says otherwise. The raw receipt is not stored.

## Submitting a receipt

Send `POST /bases/:id/receipts` with `{ provider, receipt }` and the player's bearer token. The provider verifies the opaque receipt and returns its transaction id, product id and account UUID. A binding that does not match the caller is rejected. The receipt is bound to the account, and its product goes only to the base in the route: an account with a base in several [worlds](worlds.md#home-world) picks which one gets it.

A receipt of an account whose [deletion](accounts.md#when-it-is-carried-out) was carried out while it waited for the base gets 401 `SESSION_REVOKED` with `deletion` and grants nothing, as every other request of the account: the payment is left to the store's refund. After the deletion no session of the account is left to send one.

The server saves the base and receipt together. A verified resend from the same owner returns the saved `grantedAt` and credits, without granting or scoring again. The status is `granted`, or `voided` if the grant has been refunded. A void seen before any grant, or a refund the receipt itself names, rejects a later submission with `RECEIPT_VOIDED`. A receipt granted before keeps its grant until the [refund](#refunds) is reconciled, also when a resend names it. An unknown product does not record a receipt; resend after fixing the pack. The client may consume or acknowledge a `granted` purchase through its store; resend pending purchases on restart. The server does not acknowledge them.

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

## App Store

Configure the [App Store provider](../getting-started.md#setup) with the app's bundle id. Sell consumables only. The server checks the **signed transaction** that StoreKit 2 gives the app, without a request to Apple, and grants one reward per Apple `transactionId`.

1. When buying, pass the signed-in player's exact engine `accountId` as the token: `product.purchase(options: [.appAccountToken(UUID(uuidString: accountId)!)])`. The server compares it with the caller in any letter case; an absent or different account is rejected with 401 `RECEIPT_ACCOUNT_MISMATCH`. Don't pass a `.quantity`: a purchase of several at once is rejected.
2. When StoreKit returns a verified purchase, submit the `jwsRepresentation` of its `VerificationResult` with the player's bearer token:

    ```json
    {
        "provider": "app-store",
        "receipt": { "signedTransaction": "<jwsRepresentation>" }
    }
    ```

3. Call `transaction.finish()` only after an HTTP 200 from the engine, or after 409 `RECEIPT_VOIDED`, which says that Apple refunded the purchase before it was granted. After any other answer leave it unfinished, so StoreKit keeps offering it: a finished consumable that wasn't granted is lost. Always send it again for the same base: if it was granted and only the answer got lost, the account's other bases get 401 `RECEIPT_ACCOUNT_MISMATCH` for it, however often it is sent.
4. On launch, go through `Transaction.unfinished`, and listen to `Transaction.updates` as long as the app runs. Submit each one again before finishing it. That also covers purchases that a parent approves later.

A purchase is granted when all of this holds. Otherwise it is rejected with 400 `INVALID_RECEIPT`, unless the table says something else:

| Field of the transaction                 | Rule                                                                                                                                                                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Signature                                | [Apple's](#apples-signature).                                                                                                                                                                                    |
| `bundleId`                               | `APP_STORE_BUNDLE_ID`, exactly.                                                                                                                                                                                  |
| `type`                                   | `Consumable`.                                                                                                                                                                                                    |
| `quantity`                               | 1 or absent, as with Google Play.                                                                                                                                                                                |
| `transactionId`, `originalTransactionId` | Digits, and both the same. They differ only for a restored purchase, which nobody paid for again, or a subscription's renewal, and a consumable has neither. The `transactionId` is the ledger's key.            |
| `environment`                            | `Production`, or `Sandbox` while `APPLE_SANDBOX=on`. Never another, such as `Xcode` or `LocalTesting`, which a developer's own machine signs.                                                                    |
| `appAccountToken`                        | The caller's account id, or 401 `RECEIPT_ACCOUNT_MISMATCH`.                                                                                                                                                      |
| `revocationDate`                         | Absent, or 409 `RECEIPT_VOIDED`, also for a refund of a part. If Apple reverses the refund, the transaction no longer has it and is granted. A purchase granted before keeps its grant, and a resend returns it. |

**Sandbox.** Nobody pays in Apple's sandbox, and everybody who has the app from TestFlight buys there. So `APPLE_SANDBOX` is off by default: turn it on for development and staging, and on the live server only while Apple reviews the app, since the reviewers buy in the sandbox too. Such grants have `environment` `sandbox` in the ledger, and only there: the `receipt.granted` fact doesn't say it, so event points, rankings and [analytics](analytics.md) count them as paid ones. Once it is off again, a resend of a sandbox purchase is rejected, also one that was granted.

**Without a key for Apple's API** the server can't ask for [refunds](#refunds-of-the-app-store), so a refunded App Store purchase keeps its goods, and a transaction that was signed before its refund and is sent only after it is granted. The first poll after the key is set starts from the history Apple still has.

### Apple's signature

The signed transaction is a JWS that brings its certificates along (`x5c`). It counts when:

- it is signed with ES256, whatever algorithm or key it names itself, by the first certificate;
- there are exactly three certificates, each signed by the next, which may sign others;
- the last is Apple Root CA - G3, byte for byte the one in this repository;
- the first has Apple's mark for signing receipts (`1.2.840.113635.100.6.11.1`) and the second the one for Apple Worldwide Developer Relations (`1.2.840.113635.100.6.2.1`), since Apple's root signs for many other purposes;
- all three were valid at the transaction's `signedDate`, not at the time it arrives. Apple's certificates run out, and a player who comes back after that with a purchase that was never delivered has paid all the same. Nobody can choose the date, because Apple's signature covers it.

Whether Apple revoked a certificate isn't checked, as that would take a request to Apple for every purchase. If Apple ever revokes one, turn the provider off until the engine refuses it.

The root certificate is `modules/bootstrap/certificates/AppleRootCA-G3.cer`, as [Apple PKI](https://www.apple.com/certificateauthority/) publishes it, and is valid until 2039-04-30. To check it, compare its SHA-256 fingerprint with [Apple's list of trusted roots](https://support.apple.com/en-us/126047):

```bash
openssl x509 -inform der -in modules/bootstrap/certificates/AppleRootCA-G3.cer -noout -fingerprint -sha256
```

The server compares it too, and with `APP_STORE_BUNDLE_ID` set boots only with this one: `63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79`.

## Refunds

Maintenance polls each enabled provider's `listVoided(since)` before it [freezes event rankings](events.md#when-rankings-freeze), and the freeze loop polls before it freezes a window whose template scores `receipt.granted`; a failed poll makes such a window wait for the next pass, unless the store was read [far enough](#when-a-ranking-may-freeze) before. It starts from the provider's available history, then resumes from an inclusive cursor saved per provider. A provider that can't ask its store for refunds is skipped, and its cursor stays where it was, so it starts from the store's available history once it can. A failed poll or refund does not advance that provider's cursor, so a refund that stopped at a [time limit](../getting-started.md#busy-server) is polled again by the next pass.

**A store that fails or is slow holds up nothing else.** All stores are asked at once. A pass waits at most 15 seconds for all of them together; then it applies the refunds of those that answered and does the rest of maintenance. A server that stops doesn't wait for them. The slow store goes on answering meanwhile, and the server that asked uses its answer within about a second once it is there, whether or not another pass comes; the log says `used the late answer of a slow store` with the store, how many refunds it applied (`refundedReceipts`) and the bases whose refund [waits](../arrivals.md#catch-up) (`pendingBases`). Only a window that scores `receipt.granted` waits for it, [until the store was read](#when-a-ranking-may-freeze) through the time the window was due. The answer of `POST /maintenance/prune` names the stores that couldn't be read in `failedRefundPolls`. The log says it once per server and reason (`couldn't read a store's refunds`), and once more when a pass reads the store in time again, not at every pass.

**An old answer never counts by itself**, since the store may have changed its mind. One that another pass has overtaken, on this server or another, is dropped, and the store is asked again: each answer that was used is counted beside the cursor (`answers` in `receipt_void_cursors`), so this is noticed also while a waiting refund (below) holds the cursor still. A refund in the dropped answer that the engine doesn't have yet is noted as left for later, also when the answer took over ten minutes or failed to be applied before it was overtaken. One that took longer than ten minutes waits for the next pass, which asks the store what happened since; that then wins, and both count together once it is there. So does one the server got or asked for before its [clock was right again](../getting-started.md#wrong-clock), except that the pass asks from the saved cursor, since nobody knows when that answer was from. Only a store that needs over ten minutes for every question, also a short one, is never read. The log says so (`the store took over ten minutes to answer`).

During a deploy, a server of the version before neither counts its answers nor looks at the count: until it stops, an answer that is overtaken while a refund waits can still be used, and take back a purchase whose refund the store has reversed. It doesn't say either which refunds it left for later, so once it has moved the cursor past what a new server read, a window waits until a new server has used an answer. A refund that it leaves without moving the cursor, because the store listed it late, isn't noticed before that.

**A refund that the store takes back** makes the purchase paid again, and the player [gets back what the refund took](#what-a-reversal-gives-back). If the engine had seen the refund before any grant, it forgets it, and the receipt is granted when it is sent again. Without the receipt nobody knows for which base it was, so the log says `a store took back a refund of a purchase that was never granted, but is paid`, with the `provider`, the `transactionId` and the `environment`, once per server start for as long as the store lists it and no receipt has come. An operator can then help a player who asks.

**Of a refund and a reversal, the one the store told last counts.** The ledger row keeps when the store told of the refund that was applied last (`refund_told_at`) and of the last reversal (`reversed_at`), and a pass changes a purchase only for something told later. Of two told at the same moment, the reversal counts. So it doesn't matter how often the store lists them, in what order, or to which server.

During a deploy, a server of the version before leaves a reversal alone and only logs it. A new server gives the goods back at its next poll, as long as the store still lists it: the App Store does for a week after the cursor. If the older server takes them again by an answer from before the reversal, they come back in the same way. A reversal that only older servers saw, more than a week before the first poll of a new one, isn't found: make up for it by their log lines. If you did so by hand for one of the last week, the goods come twice.

**A refund whose base has an [arrival](../arrivals.md#catch-up) that can't be processed now** is left for a later poll, and the others go on: the cursor stops just before it, so it is polled again, and a void already applied is found voided then and counts once. Meanwhile a window that scores `receipt.granted` in which the receipt has points [waits for that refund](#when-a-ranking-may-freeze), however long that takes. A reversal whose base has one is left in the same way, but no window waits for it, since it changes no points.

Voids are idempotent, including when several passes run at once, and a store may list one again. There are no webhooks.

### When a ranking may freeze

A window that scores `receipt.granted` freezes when each store was read through the time the window was due and no refund of points in it is left for later. A frozen window is never adjusted for a refund, so what is left out then stays out.

- **Read through a time** means that an answer to a question asked then or later was used, by this pass or an earlier one, on any server (`read_through` in `receipt_void_cursors`). So a store that is slow or fails in a pass doesn't hold up a window for which it was read far enough before. A question from before the window was due isn't enough, even if the store answers in time: the window waits for the next pass.
- **Left for later** are the refunds whose base has a waiting arrival, and those a store told of in an answer that was overtaken (`left_transaction_ids`). Every server knows them, also after a restart, so only the windows with points of such a receipt wait.
- While a server has an answer that took over ten minutes and isn't used yet, it freezes no such window by what was read before.

### Refunds of Google Play

Play exposes 30 days of void history. Poll regularly; an older cursor can only recover voids Play still returns. Play applies the cursor to when it detected the void, so a returned void's actual timestamp can be earlier than the cursor.

Each poll starts an hour before the cursor, but not before the oldest void Play still shows. The cursor is the time of the server that asked, and when its clock is ahead of Play's, a refund that Play saw in those seconds lies before it. The hour that is read twice changes nothing: the cursor doesn't move back, and the ledger knows which refunds it has.

**Refund with the option to revoke.** Play lists only refunds of [revoked orders](https://developers.google.com/android-publisher/voided-purchases). The engine never hears of one that you make in the Play Console, or through Google's API, without that option: the player keeps the goods, the points stay in the rankings, and `refundCount` doesn't count it.

### Refunds of the App Store

With the [three variables of its key](../getting-started.md#setup), the server asks Apple's App Store Server API for the notifications it sent about the app ([Get Notification History](https://developer.apple.com/documentation/appstoreserverapi/get-notification-history)), page by page. Each notification, and the transaction in it, must be [signed by Apple](#apples-signature), as a purchase is. These notifications count, for a consumable of the app:

| Notification          | What the engine does                                                                                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REFUND`              | Voids the purchase, as of its `revocationDate`. A refund of a part (`REFUND_PRORATED`) counts as a whole one, as it does [in a receipt](#app-store).                                     |
| `REFUND_REVERSED`     | The purchase is paid after all, once a dispute was settled: [the player gets the goods back](#what-a-reversal-gives-back). Of a refund and a reversal, the one Apple signed last counts. |
| `REVOKE`              | Nothing. It ends access through Family Sharing or an organization, which consumables don't have.                                                                                         |
| `CONSUMPTION_REQUEST` | Nothing. The player has only asked for a refund, and Apple asks for data to decide (#206). A `REFUND` follows if it agrees.                                                              |
| `REFUND_DECLINED`     | Nothing. The purchase stays paid. All other notifications say nothing about refunds either.                                                                                              |

A purchase that was refunded before its grant and is then paid after all is granted only when the app sends it again. An app that finished the transaction after `RECEIPT_VOIDED`, as [step 3](#app-store) says, doesn't: the log [tells of it](#refunds), so make up for it when the player asks.

**App Store Connect needs a notification address.** The history holds what Apple "attempted to send" to the app's address for App Store Server Notifications **Version 2**. Apple's pages don't say that anything is kept for an app without one, so [enter an HTTPS address](https://developer.apple.com/help/app-store-connect/configure-in-app-purchase-settings/enter-server-urls-for-app-store-server-notifications) of your own for production, and one for the sandbox if you use it, before the app sells anything. The engine has no route for them yet (#204). The address needn't answer well: a notification that wasn't delivered is in the history too, and Apple stops sending it after 5 more tries. Without an address, or with one of Version 1, expect empty answers: no refund is found, and nothing looks wrong. To check, refund a sandbox purchase and look for its `voided` receipt.

**A refund counts once and isn't lost:**

- The cursor moves only after Apple's last page was read and every refund in it saved. When the answer breaks off, or holds anything that isn't signed by Apple or can't be read, nothing of it counts, the log says why, and the next pass asks for all of it again.
- Each poll starts a week before the cursor, since Apple doesn't say how soon a notification is in its history, only that it tries to send one for up to 157 hours. The days that are read twice change nothing: the ledger knows which refunds it has. So every question covers at least a week, with 20 notifications a page. That may take over 15 seconds: the answer is [used once it is there](#refunds).
- Apple goes by when it told of a refund, so a refund of an old purchase is found too.
- A refund of a purchase the engine never saw is remembered, and refuses the receipt if it still comes.

**When Apple keeps refusing,** such as for a revoked key, or a notification can't be read, which stays in the history for up to 180 days, App Store purchases keep their goods, and windows that score `receipt.granted` wait, with every [season](worlds.md#leagues-and-seasons) that counts one. The log says so once per server and reason: `couldn't read a store's refunds` with why, and `rankings that score receipts wait`. To let them freeze, take the three variables out and restart the servers: they freeze without Apple's missing refunds, and a frozen ranking isn't changed later. The cursor stays, so once the key is set again the refunds are read from there.

**Apple keeps 180 days of history, and 30 of the sandbox.** If the server didn't ask for longer than that, the next poll starts from the oldest day Apple still has, and refunds told of before it aren't found: those purchases keep their goods. The engine can't void one by hand. For a player you suspect, ask Apple's [Get Refund History](https://developer.apple.com/documentation/appstoreserverapi/get-refund-history) with the `transactionId` of any of their receipts in the `receipts` table; it lists all refunds of that customer. Then [ban](accounts.md#bans) the player if it's called for. The same holds for refunds from before the address was entered.

**Sandbox.** Its refunds are asked for by themselves, only while `APPLE_SANDBOX=on`, with a cursor of their own (`app-store:sandbox`, also in `failedRefundPolls`). While it is off they change nothing. Once it is on again, they are read from where that cursor stopped, at most 30 days back. They never count in `refundCount`, and no ranking waits for them.

### What a refund takes back

Reconciliation counts the refund on the account (`refundCount`), so operators can [find serial refunders](accounts.md#finding-an-account), marks the receipt `voided` and recovers its saved credits, not the product's current reward. The grant no longer counts toward the product's limit, which frees a slot in the period it counted for. It takes what is held, adds any resource shortfall to `debt`, and retains a count of the purchase's items it could not recover (`unrecoveredItems`; items missing of the event and quest rewards below aren't in it). Items are fungible; used items and their effects are not undone. A resource credit that repaid existing debt is recoverable too. The payer's account refund count increments once per voided grant whose `environment` is `production`: not for a test purchase, which nobody paid for, nor for unmatched voids or payouts recovered from other alliance members.

The same transaction takes the lock of each window the receipt scored in, which a freeze takes too, so a refund lands wholly before a window's rankings freeze or after. It subtracts the receipt's saved event and quest contributions from [windows not frozen yet](events.md#leaderboards-and-freezing) and [current quest periods](quests.md#progress-and-claims). It recovers rewards that no longer qualify when their original credits were saved. Frozen rankings and their [prizes](prizes.md) are unchanged. The `receipt.voided { productId }` fact lands when the engine reconciles the void, after recovery.

### What a reversal gives back

The base gets what the void took of the purchase, by its ledger row: the resources and the debt they had paid, and the `items` less the `unrecoveredItems`. They come as a grant does: debt first, then storage up to its cap, items in full, also when the product has changed or left the pack since. For example, a pack gave 500 gems and 3 speedups, and the player had spent all the gems and used 2 speedups before the refund. The void left 500 gems of debt, took 1 speedup and saved 2 as unrecovered.

- The reversal pays the 500 of debt and gives 1 speedup, so the player is where they were before the refund.
- If the player has paid the debt since, with gems earned or bought, all 500 go to storage: they paid for the purchase and for the debt.
- If they have paid 200 of it, 300 pay the rest and 200 go to storage.
- What a storage cap leaves no room for is lost, as with a grant. Premium resources have no cap.

The receipt is `granted` again. Its `amounts` and `debtPaid` are now what was credited this time, and its `items` stay those of the purchase, so another refund takes back what the player has of it. A receipt sent again returns these. `refundCount` goes down by one, unless it was a test purchase, which never counted.

**It holds its slot of the product's limit again,** in the period it counted for. If another purchase has taken that slot since, both stay, since both are paid. The product is then over its limit: it is sold out, and [reserving](#reservations) it is refused, until refunds or a new period bring the count below the limit.

**Points don't come back.** Event points, quest progress, and the tiers, steps and [prizes](prizes.md) that went with them stay as the refund left them, in every window and period, frozen or not, and the purchase doesn't score again. A second refund takes no points either.

The player finds a `receipt.restored` report in the inbox, dated when the goods came. Its payload is `{ provider, transactionId, productId, reward: { resources, items }, debtPaid }`: `reward` is what reached storage and the inventory, `debtPaid` the resources that paid debt. No push is sent and no [fact](events.md#facts) recorded, so [analytics](analytics.md) show only the refund.

A refund applied by a server of an earlier version may have counted items in `unrecoveredItems` that were missing of event or quest rewards. Such a purchase gets back that much less of the same item.

## Fake provider

With `RECEIPTS_FAKE=1`, which the server refuses with `NODE_ENV=production`, a local client can send:

```json
{
    "provider": "fake",
    "receipt": { "transactionId": "test-1", "productId": "starter.pack" }
}
```

Include an optional `accountId` inside `receipt` to test binding; otherwise the fake adapter uses the caller's UUID. With `"environment": "production"` the purchase counts as paid, so its refund counts on the account. The fake provider trusts this payload and is for development and tests only. A test can pass a `FakeReceiptProvider` instance to `createApp`, call `provider.void(transactionId, voidedAt)`, and run maintenance. Its staged voids are in memory; the ledger and cursor persist.
