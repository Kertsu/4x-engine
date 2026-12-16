# Pack identity and versions

## pack.json

Every pack has a `pack.json`, which says what the pack is. Without it the server doesn't boot.

```json
{
    "id": "my-game",
    "version": "2026-12-16",
    "serverOnly": ["events.json"],
    "minClientVersion": { "ios": "1.4.0", "android": "1.4.0" }
}
```

| Field              | Meaning                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | The game, a lowercase slug. It can never change on a database that has run the pack.                                                                                                  |
| `version`          | Any one line of text, [new for every change](#history-and-new-versions) to the pack. A date works well, with a suffix for a second patch on the same day.                             |
| `serverOnly`       | Optional. Files clients must not see, as paths inside the pack. Each must be a file this pack has; `pack.json` itself can't be listed.                                                |
| `minClientVersion` | Optional. The oldest app version that understands the pack, for any of `ios`, `android` and `web`: numbers with dots between them. The server only reads it; nothing enforces it yet. |

`serverOnly` is also only read for now: the server doesn't send any pack file to clients yet.

## A folder instead of one file

`buildings`, `units`, `encounters`, `research`, `items`, `roles`, `events`, `quests`, `store` and `products` can each be a folder of files instead of one file, so a patch to one building changes one small file:

```
content/my-game/
  pack.json
  resources.json
  buildings/
    10-hall.json        one building: { "id": "hall", "levels": [...] }
    20-walls.json       several: [{ "id": "wall", ... }, { "id": "gate", ... }]
```

- Each file holds one entry or a list of entries, written as they are in the one file.
- The files are put together in the order of their names, and that is the order of the list, such as the order of offers in the store. Names are compared character by character, the same on every computer: digits before capitals before small letters, so `10.json` comes before `9.json`. Number them `010-`, `020-` to set the order.
- Names use letters, digits, `.`, `_` and `-`, and end in `.json`. Any other file, a folder inside, or no file at all stops the boot, so no entry is left out unnoticed. Hidden files, such as `.DS_Store`, are ignored.
- A kind that is both a file and a folder, or an id in two files, stops the boot with `PACK_DUPLICATE_KIND_SOURCE`.
- In a `quests/` folder, the [reset times](quests.md) go in one file of their own, in the form of `quests.json`: `{ "reset": { "offsetSeconds": 3600 }, "quests": [] }`.

Everywhere else these docs say `units.json`, a `units/` folder works too. The other files, such as `resources.json` and `map.json`, can't be folders.

## Hashes

At boot the server works out a SHA-256 hash of every file, and one of the whole pack from the hashes and paths of its files, `pack.json` included. So any change that matters gives the pack another hash: a number, the order of a list, a new `version`, or an entry that moves to another file.

A hash covers what the JSON says, not how it is written. Key order, whitespace, line endings, and `1.0` or `1` make no difference, so reformatting a file or checking it out on another system keeps its hash. Text has to be exactly the same: an `é` stored as one character differs from an `é` stored as two.

The server also lists the ids each file defines. Ids in the lists of `base.json`, `map.json` and `profile.json` carry the name of their list, such as `spawns.north-camp`.

## History and new versions

Each game has a database of its own, and one pack is active in it: the one its servers run. The table `pack_versions` keeps every pack the database has run, with its version, hashes and ids. When a server boots, it checks its pack against that history, then makes it the active one:

| Pack in this database                                 | Result                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Active already                                        | Boots. Nothing changes.                                                                     |
| A hash it never ran                                   | Boots and becomes active. A new hash always counts as newer, whatever its `version` says.   |
| A version it ran before, now with other files         | Refused with `PACK_VERSION_REUSED`, which lists the changed files. Give it a new `version`. |
| Ran before the active one                             | Refused with `PACK_DOWNGRADE`.                                                              |
| Ran after the active one (after an allowed downgrade) | Boots and becomes active again.                                                             |
| Another `id` than the packs before                    | Refused with `PACK_ID_MISMATCH`: this is another game's pack or another game's database.    |

A refused boot leaves the history as it was, and the active pack stays active. Servers that start together take turns, so each is checked against what the one before it left, and the last one's pack is active. Servers that already run don't notice a new pack: they keep their own until they restart, and one that restarts with the old pack is refused.

Which pack is older depends on when the database first ran it, by the database's clock, never on the text of `version`. A pack this database has never run can't be recognised as old.

**Roll forward, not back.** To undo a patch, take the old files, give `pack.json` a new `version` and deploy that. For development, `PACK_ALLOW_DOWNGRADE=true` lets an older pack boot again. The other checks stay, and the server refuses the variable with `NODE_ENV=production`, so set that on every production server.

While you work on a pack locally, change `version` whenever you change a file, or start with an empty database.

## Changed numbers in a live game

A new pack takes effect when the servers restart with it.

- **What was started or paid keeps its terms.** A running build, training or research job keeps its end time, and a march that has left keeps its arrival time. Nothing is refunded or charged again.
- **What runs on by itself uses the new numbers at once**: production, storage caps, the effects of levels, and unit stats in fights that aren't worked out yet. That includes the time before the patch: production is only worked out when a base is next read, so everything since then is counted at the new rates. A base last settled 8 hours before a patch that doubles a mine gets those 8 hours doubled too.
