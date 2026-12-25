# Items

```jsonc
// items.json (one entry); the file is optional
{ "id": "item-a", "effect": { "type": "resources", "amounts": { "food": 500 } } }
```

An item is an id plus one `effect` from a fixed set the engine understands; an unknown `type` fails validation, like an unknown `grants` key. Each base has an inventory `{ itemId: count }`; counts never go below 0. Using an item spends `count` of them (default 1) and applies the effect `count` times; every item asked for is spent, even if part of the effect is wasted (resources past a cap, say). Without enough items it fails with `INSUFFICIENT_ITEMS` and spends nothing. A `count` that isn't a positive integer is `INVALID_COUNT`, and an id the pack doesn't have is `UNKNOWN_ITEM`. Each use records an [`item.used`](events.md#facts) fact with the item and `count`, so an event or quest can score "use 5 speed-ups". A use that is refused records nothing.

A [retired](versioning.md#retiring-an-entry) item is never granted anew: live content may not grant it or cost it. Bases keep their stacks and can use them, and a perk already running runs to its end.

| Effect      | Fields                                                                                                                              | Using it                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `resources` | `amounts`                                                                                                                           | Adds `amounts`, up to each resource's [storage cap](README.md#resources).                  |
| `vipPoints` | `amount` (positive integer)                                                                                                         | Adds permanent [VIP](vip.md) points; requires `vip.json`.                                  |
| `speedup`   | `seconds`, `queue` (`build`, `training`, `heal`, `research` or `any`)                                                               | Ends one running job in `queue` `seconds` sooner, but no earlier than now.                 |
| `perk`      | `seconds`; optional `group`, `grants`, `modifiers`, `buildHelpBonusSeconds`                                                         | Starts a timed perk. At least one grant, combat modifier, or build help bonus is required. |
| `unlock`    | Exactly one: an `avatar` or `frame` ID from [`profile.json`](profiles.md), or a `commander` from [`commanders.json`](commanders.md) | Permanently unlocks that cosmetic or commander for the base.                               |
| `drop`      | `drop`, a table of [`drops.json`](drops.md)                                                                                         | Rolls once on the table for each item used, and credits what the rolls give.               |

A speed-up needs a `target`, `{ queue, jobId }`: the queue (`build`, `training`, `heal` or `research`) and the job's `id` in that queue, as the base view shows it. A job keeps its id until it ends, while its place in the queue changes when another one ends, so a late tap can't speed up the wrong job. A missing target, a job that has ended or never existed, or a queue the item doesn't cover is `INVALID_TARGET` and spends nothing. Using `count` speed-ups at once ends the job `count × seconds` sooner, still no earlier than now, and spends all of them even if fewer would have done. Only `endsAt` changes, and completion stays lazy: a job whose new end is now finishes at once, and any other finishes at the next settle after it.

A perk is stored as `{ itemId, startedAt, endsAt }`. While it is active its `grants` (same keys as a building's) go to `grantsFor` through `extra`, and its `modifiers` (same shape as research's) are added to the attacker modifiers copied onto a march when it is sent, so a perk that ends while the march is out still counts for its fight, and the fight never needs the sender's perks. Expiry is lazy: an expired perk is ignored on read and dropped by the next settle that saves. Perks are identified by `group`, which defaults to the item id: using a perk while one of the same group is active doesn't stack or extend it, it restarts it, replacing the old one with `endsAt = now + seconds`. An 8-hour perk used at 04:00 ends at 12:00; used again at 09:00, it ends at 17:00. A perk can only be used one at a time (`count` above 1 is `INVALID_COUNT`), since more would only restart it. Give different sizes of one perk the same `group` so they replace each other. If a perk's grant ends while jobs it made room for are running, they finish; new ones are refused until there is room again.

Building levels, research levels and units take an optional `itemCost`, `{ itemId: count }`, deducted together with `cost` (per unit for training, like `trainCost`); without enough items the job is refused with `INSUFFICIENT_ITEMS` and nothing is spent.

Use unlock items one at a time (`INVALID_COUNT` otherwise). A default or previously unlocked cosmetic returns `ALREADY_UNLOCKED` without consuming the item. Unlocks do not equip the cosmetic. A [commander](commanders.md#getting-them) the base owns already gives its `duplicateItems` instead; without those it is `ALREADY_UNLOCKED` too.

Items come from encounter rewards (see below), event rewards, the [store](store.md), [drop tables](drops.md) and second [commanders](commanders.md#getting-them). Trading is not part of the engine yet.
