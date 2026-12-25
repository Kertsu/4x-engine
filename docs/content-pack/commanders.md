# Commanders

```jsonc
// commanders.json (one entry); the file is optional
{
    "id": "commander-a",
    "slots": ["leader", "companion"],
    "synthesize": { "itemCost": { "fragment-a": 10 } },
    "duplicateItems": { "fragment-a": 5 },
}
```

A commander is a leader or a companion of a base's troops. The pack lists them, in one file or [a folder](versioning.md#a-folder-instead-of-one-file), and the client gives them their names and art. A pack without the file has none.

| Field            | Meaning                                                                              |
| ---------------- | ------------------------------------------------------------------------------------ |
| `id`             | Unique among the commanders, and [there for good](versioning.md#ids-are-forever).    |
| `slots`          | Where it can serve: `leader`, `companion` or both. At least one.                     |
| `synthesize`     | Optional. `itemCost`, `{ itemId: count }`: the items that make it. At least one.     |
| `duplicateItems` | Optional, `{ itemId: count }`: what a base gets for a second one. At least one item. |

An unknown item, slot or field, an id that is there twice, or `duplicateItems` with an item that unlocks the same commander, stops the boot.

## Owning them

A base owns a commander once and for good, with the time it unlocked it. The [base view](../getting-started.md#api) lists them for its owner in `commanders`, in the pack's order, each `{ id, unlockedAt }`. No other player sees them.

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

So far a base can only own commanders. Levels, stars and skills follow, and then leading marches and garrisons.
