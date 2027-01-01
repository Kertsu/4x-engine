# Commanders

```jsonc
// commanders.json (one entry); the file is optional
{
    "id": "commander-a",
    "slots": ["leader", "companion"],
    "synthesize": { "itemCost": { "fragment-a": 10 } },
    "duplicateItems": { "fragment-a": 5 },
    "levels": [{ "xp": 0 }, { "xp": 100 }, { "xp": 250 }],
    "stars": [
        { "maxLevel": 2 },
        { "itemCost": { "fragment-a": 5 }, "cost": { "food": 500 }, "maxLevel": 3 },
    ],
}
```

A commander is a leader or a companion of a base's troops. The pack lists them, in one file or [a folder](versioning.md#a-folder-instead-of-one-file), and the client gives them their names and art. A pack without the file has none.

| Field            | Meaning                                                                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `id`             | Unique among the commanders, and [there for good](versioning.md#ids-are-forever).                                                        |
| `slots`          | Where it can serve: `leader`, `companion` or both. At least one.                                                                         |
| `synthesize`     | Optional. `itemCost`, `{ itemId: count }`: the items that make it. At least one.                                                         |
| `duplicateItems` | Optional, `{ itemId: count }`: what a base gets for a second one. At least one item.                                                     |
| `levels`         | Optional. The [experience](#levels-and-stars) each level takes. Without them it has one level.                                           |
| `stars`          | Optional. What each [star](#levels-and-stars) costs and how far it lets the level rise. Without them its level can rise to the last one. |

An unknown item, slot or field, an id that is there twice, or `duplicateItems` with an item that unlocks the same commander, stops the boot.

## Levels and stars

Both lists start with what every commander has for free: level 1 with 0 experience, and one star.

- **`levels`:** the first entry is level 1 and has `"xp": 0`. Each `xp` is the experience in all that a commander needs for the level, not what it needs after the level before, as with the `points` of [VIP](vip.md) levels. In the example level 3 takes 250 experience in all.
- **`stars`:** the first entry is the star every commander has. It has only a `maxLevel`. Every later one is paid for, with an `itemCost`, `{ itemId: count }`, and optionally a `cost`, `{ resourceId: amount }`. `maxLevel` is the highest level the commander reaches with that star. In the example a commander stops at level 2 until it has its second star.

The boot stops when the `xp` of the levels or the `maxLevel` of the stars don't rise from each entry to the next, a `maxLevel` is over the last level, the first level needs experience, the first star costs something, a later one has no `itemCost`, or a cost names an unknown item or resource. A live commander's star may not cost anything [retired](versioning.md#retiring-an-entry).

A patch can [only add entries at the end](versioning.md#lists-only-grow) of either list. It may change the `xp`, the costs and the `maxLevel` of the entries that are there. Adding `stars` to a commander that had none stops its level at the first `maxLevel` at once, until its base pays for the next star.

## Owning them

A base owns a commander once and for good, with the time it unlocked it. The [base view](../getting-started.md#api) lists them for its owner in `commanders`, in the pack's order, each `{ id, unlockedAt, level, maxLevel, xp, stars }`: `xp` is its experience in all, and `maxLevel` the cap its stars give its level. No other player sees them.

The base keeps a commander's experience and its stars. The level follows from them and from the pack, so a patch that changes `levels` or a `maxLevel` applies at once. A commander can then have more than the pack allows: experience over the cap, or more stars than there are. It keeps both, and the view shows them as they are, while its level stops at the cap and extra stars count as the last one. Once a pack allows more again, they count in full.

They stay when the pack [retires](versioning.md#retiring-an-entry) one, and the pack can't leave out a commander it had. They go when the player's [account is deleted](accounts.md#what-is-deleted-and-what-is-kept).

## Getting them

An [item](items.md) with the effect `{ "type": "unlock", "commander": "commander-a" }` unlocks one when it is used, one item at a time. The item can come from anywhere items come from, such as a [drop table](drops.md), a quest or the store.

- **A new commander** is the base's from then on.
- **One it owns already** gives its `duplicateItems` instead, and the item is spent. Without `duplicateItems` the use is refused with `ALREADY_UNLOCKED`, and nothing is spent.

This stays so when the commander is [retired](versioning.md#retiring-an-entry), for the items that bases still have. Live content may not name a retired one, so an item that unlocks it has to be retired with it.

`POST /bases/:id/commanders/:commanderId/synthesize` makes one from items: it pays the `itemCost` of `synthesize` and unlocks the commander, and returns the base. Whatever refuses it spends nothing:

| Code                 | Status | When                                                      |
| -------------------- | ------ | --------------------------------------------------------- |
| `UNKNOWN_COMMANDER`  | 400    | The pack has no commander with this id.                   |
| `ALREADY_UNLOCKED`   | 409    | The base owns it. Synthesis never gives `duplicateItems`. |
| `RETIRED`            | 409    | The pack has retired it.                                  |
| `NOT_SYNTHESIZABLE`  | 409    | It has no `synthesize`.                                   |
| `INSUFFICIENT_ITEMS` | 409    | The base has too few of an item.                          |

## Experience

An [item](items.md) with the effect `{ "type": "commanderXp", "amount": 50 }` gives experience to the commander it is used on, `{ "target": { "commanderId": "commander-a" } }`. Any `count` can be used at once, for `count × amount`, and one use may raise it several levels.

Experience stops at the `xp` of the highest level its stars allow, `maxLevel`. What is over is lost, as resources past their storage cap are, and every item used is spent. When the commander is there already, the use is refused with `MAX_LEVEL_REACHED` and spends nothing. A commander the base doesn't own, or no target, is `INVALID_TARGET`.

## Stars

`POST /bases/:id/commanders/:commanderId/stars` with `{ "star": 2 }` pays for the next star of a commander the base owns, its `itemCost` and `cost`, and returns the base. The star is there at once, without a queue, and raises the cap of the level. `star` is one more than the commander has, so of two taps on one star the second is refused instead of paying for the star after it. Whatever refuses it spends nothing:

| Code                     | Status | When                                                                                 |
| ------------------------ | ------ | ------------------------------------------------------------------------------------ |
| `UNKNOWN_COMMANDER`      | 400    | The pack has no commander with this id.                                              |
| `COMMANDER_NOT_OWNED`    | 409    | The base doesn't own it.                                                             |
| `NOT_NEXT_STAR`          | 409    | `star` isn't one more than the commander has, such as when it was paid a moment ago. |
| `MAX_STARS_REACHED`      | 409    | The pack has no star after those the commander has.                                  |
| `INSUFFICIENT_RESOURCES` | 409    | The base has too little of a resource.                                               |
| `INSUFFICIENT_ITEMS`     | 409    | The base has too few of an item.                                                     |

A commander that is [retired](versioning.md#retiring-an-entry) goes on gaining experience and stars.

Skills follow, and then leading marches and garrisons.
