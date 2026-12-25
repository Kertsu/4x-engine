# Drop tables

A drop table is a named list of possible rewards with their chances. The pack decides what rolls on one; the engine has no word for an egg, a crate or a chest.

```jsonc
// drops.json; the file is optional, and can be a folder
[
    {
        "id": "golden-egg",
        "entries": [
            { "id": "rare-hero", "weight": 3, "reward": { "items": { "hero-scroll": 1 } } },
            { "id": "speedups", "weight": 27, "reward": { "items": { "speedup-1m": 5 } } },
            { "id": "dust", "weight": 69, "reward": { "resources": { "food": 500 } } },
            { "id": "nothing", "weight": 1, "reward": {} },
        ],
    },
]
```

| Field       | Meaning                                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | The table, a lowercase slug, unique among tables.                                                                                                                                                 |
| `showOdds`  | Optional, default `true`. `false` keeps the table's chances from players. Tables that are [for sale](#hidden-chances) can't hide them.                                                            |
| `entries`   | At least one. Each has an `id`, unique within its table, a `weight` and a `reward`.                                                                                                               |
| `weight`    | A whole number from 1. An entry comes up for its share of the table's weights: 3 out of 3 + 27 + 69 + 1 = 100 is 3%.                                                                              |
| `reward`    | `{ resources?, items? }` with known ids and positive whole amounts, like a store offer's, each at most 900,719,925,474 so that 10,000 rolls stay a safe whole number. It may be `{}`, for a miss. |
| `guarantee` | Optional: at least one of `entries` within `within` rolls in a row (see [Guarantees](#guarantees)).                                                                                               |

Boot fails with `INVALID_CONTENT_PACK` for a repeated table or entry id, a table without entries, a weight that isn't a whole number from 1, an unknown resource or item, an amount above 900,719,925,474, a [guarantee](#guarantees) that isn't valid, any other field, a table whose weights add up to more than 281,474,976,710,655 (2^48 − 1, the most the random source rolls from), and a chance that players would see as 0% (below).

Prefer giving items to plain resources: resources past a storage cap are lost, while items are always kept in full.

## Rolling

Each roll is one whole number from 0 up to the sum of the weights, from the engine's random source: cryptographically secure on a server, fixed in tests. Every number stands for exactly one entry, the entries taking their weight's worth of numbers in their order, so each entry comes up for exactly its share and nothing is biased. Nothing a client sees or sends decides a roll.

## Drop items

An item with the effect `{ "type": "drop", "drop": "golden-egg" }` rolls on that table when it is used. Using `count` of them at once makes `count` separate rolls in one action, at most 10,000, the most a request may use of any item: the route answers `400 BAD_REQUEST` above it, and core refuses it with `INVALID_COUNT`. Without enough items nothing is rolled or spent (`INSUFFICIENT_ITEMS`). Boot fails for a drop item whose table doesn't exist.

What the rolls give together is credited like any other reward: resources pay debt first and then fill storage up to the caps, premium resources and items in full. A drop item among the rewards stays in the inventory; it isn't opened by itself. Each use also records an [`item.used`](events.md#facts) fact, so an event can score "open 10 eggs".

The answer to the use route has the base and, beside it, what the rolls gave:

```json
{
    "opened": {
        "drop": "golden-egg",
        "entries": [
            { "entryId": "speedups", "times": 3 },
            { "entryId": "dust", "times": 7 }
        ],
        "reward": {
            "resources": { "food": 2500 },
            "items": { "speedup-1m": 15 },
            "debtPaid": { "food": 1000 }
        }
    }
}
```

`entries` lists each entry that came up, once with how often, in the table's order, so the answer stays small however large `count` is. `reward` is what was really credited: `resources` what reached the balance after the storage caps, `debtPaid` what paid off debt, and `items` the items. Amounts of 0 are left out, so here 3500 food was rolled, 1000 paid debt, 2500 fitted below the cap, and none was lost.

The rolls happen in the transaction of the player's action, and their result is saved with its [`Idempotency-Key`](../getting-started.md#sending-a-request-twice). A request sent again gets the same `opened` with the base as it is now, and nothing is rolled again. When the transaction has to start over, after a lost lock for example, the rolls are made again from scratch, and nothing of the first ones is kept.

## Guarantees

With a 3% chance, about 1 player in 20 still has nothing after 100 rolls. A guarantee puts a limit on that bad luck: `"guarantee": { "within": 30, "entries": ["rare-hero"] }` gives at least one of the named entries in any 30 rolls in a row.

| Field     | Meaning                                                                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `within`  | A whole number from 2 to 2,147,483,647.                                                                                                                |
| `entries` | At least one entry of the same table, each named once.                                                                                                 |
| `count`   | Optional, default `"separate"`: each item that rolls on the table has its own count per base. `"shared"`: everything that rolls on it counts together. |

Boot fails with `INVALID_CONTENT_PACK` for a `within` that isn't a whole number in that range, no entries, an entry the table doesn't have or one named twice, an unknown `count`, and any other field.

**The count** is how many rolls in a row gave none of the named entries. When the last `within - 1` rolls gave none, the next roll is guaranteed: it picks only among the named entries, by their own weights. With `within: 30` that is the 30th roll after 29 misses, never the 31st. Any roll that gives one of them, lucky or guaranteed, sets the count back to 0. A guaranteed roll is one whole number below the sum of the named entries' weights, from the same random source as any roll, so among them too each comes up for exactly its share: with `"entries": ["gold", "silver"]` of weights 2 and 3, a guaranteed roll gives gold 2 times in 5.

Several rolls in one use count one by one, so using 30 at once always gives at least one, and 90 at once at least 3. A table without a guarantee counts nothing.

The count never expires. It is saved with the base in the transaction of the use, together with the items and the [result](#drop-items) the rolls gave, so a request sent again counts nothing, and a transaction that starts over counts from the saved count again. Uses on one base wait for each other's lock, also on two servers, so each counts on from the one before. A base keeps only counts above 0, so one that never missed keeps none.

**What a player really gets.** The chances that [`GET /drops/:dropId`](#chances) shows are those of a normal roll, from the table's weights. The guarantee is shown beside them, as `{ within, entries }`, and never mixed in, because a guaranteed roll isn't a normal one. Together they give more than the chance says. With `rare-hero` at 3% and `within: 30`:

|                                          | Without the guarantee | With it      |
| ---------------------------------------- | --------------------- | ------------ |
| At least one `rare-hero` in 30 rolls     | 59.9% of players      | Every player |
| On average, one `rare-hero` per          | 33.3 rolls            | 20.0 rolls   |
| Share of all rolls that give `rare-hero` | 3%                    | About 5.0%   |

**A player's counts** are listed by [`GET /bases/:id/drops`](../getting-started.md#api), for the base's owner only: `[{ drop, itemId, count, guaranteedIn }]`, one for each item that rolls on the table, in pack order, or one with `itemId: null` for a `"shared"` count. Counts at 0 are listed too, so a player sees "guaranteed in 30" before the first roll. `guaranteedIn` is the roll that will be guaranteed: 1 means the next one, never less. A table that hides its chances is left out here, from `GET /drops/:dropId` (`404 ODDS_HIDDEN`), from the `opened` of a use, and from every answer about a base: its guarantee and its counts stay on the server, although they still work. A table that nothing rolls on is left out too.

### Pack updates

A [pack update](versioning.md) takes effect at the next roll. Counts stay with the base whatever changes, so nothing a player has counted is lost by a change that is undone later.

| Change                                          | What the count does                                                                                                                                                                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `within` lower                                  | Counts on. A count at or past the new `within - 1` makes the next roll guaranteed.                                                                                                                                                                           |
| `within` higher                                 | Counts on from where it is, towards the new `within`.                                                                                                                                                                                                        |
| A guarantee added to a table that had none      | Starts at 0: the misses before weren't counted, since a table without a guarantee counts nothing.                                                                                                                                                            |
| A guarantee taken away                          | Stays as it is, unshown, and nothing is counted while it is gone. Put back, it counts on from there.                                                                                                                                                         |
| `"separate"` to `"shared"`                      | The shared count starts at the highest count saved on the table. The first roll replaces the items' counts with it.                                                                                                                                          |
| `"shared"` to `"separate"`                      | Each item's count starts at the shared one. The first roll gives every item that rolls on the table its own copy of it and removes the shared one. So going to `"shared"` and back gives every item the highest count.                                       |
| An item that rolls on another table now         | Its count on the old table stays there, for if it rolls there again, and is unused unless that table is or becomes `"shared"`: then it counts towards the highest count saved there. On the new table it has that table's count, 0 if it never missed there. |
| Entries named in the guarantee added or removed | Counts on: from then on a miss is a roll without one of the entries named now. An entry that leaves the table must leave the guarantee too, or the boot fails.                                                                                               |

## Chances

Players read a table's chances with [`GET /drops/:dropId`](../getting-started.md#api), which answers `404 ODDS_HIDDEN` for a table with `showOdds: false`. They are the chances of a normal roll; a [guarantee](#guarantees) is shown beside them. The chance the engine shows for an entry is its weight out of the sum of the table's weights, in percent, rounded half up to 4 decimals: 1 out of 3 is `33.3333`. It is worked out from the same weights that are rolled, so it can't drift from them. The chances of a table add up to 100 within that rounding.

An entry whose chance would round to `0` can still come up, so a table that shows its chances may not have one: its weight must be at least one two-millionth of the sum (a chance of 0.00005% shows as `0.0001`). Boot fails otherwise. A table with `showOdds: false` may have such an entry.

## Hidden chances

`showOdds: false` keeps a table's chances to the server. Both app stores are reported to require showing the chances of random rewards sold for money, so the engine refuses to start, with `HIDDEN_ODDS_FOR_SALE`, when players can buy a table that hides them. It names each such table and one way to buy it:

```
HIDDEN_ODDS_FOR_SALE: drop table "golden-egg" hides its chances but is for sale: product "starter.pack" gives item "ticket", offer "egg-deal", priced in item "ticket", gives item "golden-egg", item "golden-egg" rolls on drop table "golden-egg"
```

A [guarantee](#guarantees) changes none of this: it picks only among entries of the table, whose weights are at least 1 and whose chances are checked like any other, and a table that hides its chances also hides its guarantee.

What counts as bought starts from what is sold: the rewards of every real-money [product](receipts.md) and of every [store offer](store.md) priced in a [premium resource](README.md#resources). From there the engine follows, step by step, the table each drop item rolls on and what that table's entries give, the resources that a `resources` item gives, the `duplicateItems` of the [commander](commanders.md) an item unlocks, and the offers priced in any item or resource found this way: a ticket bought with gems, or an egg bought with gold that a product sells. It goes on until it finds nothing new, so circles end, and it names one way to buy the table, starting with the seller. The other item effects give nothing to follow: speed-ups, perks and cosmetics, and VIP points, which count as a reward for paying (below).

The check stops at rewards for having paid: an event tier or a quest step that counts purchases (`receipt.granted`, or `purchase.made` in anything players can buy) or the use of something bought (`item.used`, such as "open 10 eggs" for eggs sold for gems), VIP points, and the VIP daily reward. **Don't let such a reward give a drop item whose table hides its chances.** Players earn it by paying, so it is likely to count as sold, and the engine doesn't stop that pack. A table that can only be reached through rewards nobody pays for, such as encounters, sign-in or offers priced in something that isn't sold, may hide its chances.

`drops.json`, or a `drops/` folder, is only read by servers and never [sent to clients](versioning.md#serving-the-pack-to-clients), as if it were listed in [`serverOnly`](versioning.md#packjson), since it can hold the chances of a hidden table.
