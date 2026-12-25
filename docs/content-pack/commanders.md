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

An unknown item, slot or field, or an id that is there twice, stops the boot.

## Owning them

A base owns a commander once and for good, with the time it unlocked it. The [base view](../getting-started.md#api) lists them for its owner in `commanders`, in the pack's order, each `{ id, unlockedAt }`. No other player sees them.

They stay when the pack [retires](versioning.md#retiring-an-entry) one, and the pack can't leave out a commander it had. They go when the player's [account is deleted](accounts.md#what-is-deleted-and-what-is-kept).

How a base gets commanders, and what they do, follows.
