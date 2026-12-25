# Content pack

How a game's JSON pack is laid out and validated. Per-mechanic rules live in the files next to this one; see [the index](../../README.md#docs).

```
content/<game>/
  pack.json   resources.json   buildings.json   units.json   classDamage.json   encounters.json   map.json   base.json   profile.json   time.json   research.json   items.json   roles.json   commanders.json   events.json   matches.json   store.json   drops.json   chat.json   notifications.json
```

`pack.json` says [which game and version](versioning.md#packjson) the pack is. It, `resources.json` and `buildings.json` are required. A file that is missing, isn't JSON or breaks a rule stops the boot with `INVALID_CONTENT_PACK`, which names the file or the place in the pack. Most lists can also be [a folder of files](versioning.md#a-folder-instead-of-one-file).

## Resources

```json
[
    { "id": "food", "starting": 500, "defaultStorage": 1000 },
    { "id": "gems", "premium": true }
]
```

`resources.json` lists resources and their starting amounts (`starting` defaults to 0). Regular resources (`premium` omitted or `false`) require `defaultStorage`; each building's current level adds its `storage` to that cap.

`premium: true` means uncapped, never plundered, and never produced by buildings. Boot rejects `defaultStorage`, building `storage`, and building `productionPerHour` for a premium resource, even at zero. Research levels cannot grant `storage`. Premium resources otherwise work like regular resources: they can be spent, gathered, or awarded.

Every resource gain, including positive net production, first repays any debt for that resource. The remainder fills storage for a regular resource or is credited in full for a premium resource. Debt is separate from the spendable balance, which never goes negative.

A [retired](versioning.md#retiring-an-entry) resource keeps every base's balance and debt, and they can still be spent. Live content may not grant, cost or produce it, and it may not have `starting`.

## Buildings and units

```jsonc
// units.json (one entry); the file is optional
{
    "id": "knight",
    "trainCost": { "food": 400, "gold": 10 },
    "trainSeconds": 90,
    "trainedIn": "barracks",
    "requires": [{ "buildingId": "hall", "level": 2 }],
    "class": "class-b",
    "stats": { "hp": 30, "atk": 6, "def": 50, "speed": 2, "load": 40 },
    "power": 12,
}
```

```jsonc
// buildings.json (one level of a building): levels[i] describes level i + 1, and a patch only adds levels at the end
{
    "cost": { "food": 400 },
    "buildSeconds": 300,
    "productionPerHour": { "bread": 720 },
    "consumptionPerHour": { "food": 1080 },
    "storage": { "bread": 1000 },
    "protected": { "bread": 200 },
    "trainCapacity": 50,
    "hospital": { "capacity": 200, "woundedPercent": 40 },
    "grants": { "marches": 1 },
    "modifiers": [{ "stat": "hp", "percent": 10, "class": "class-b", "when": "defending" }],
    "effects": [{ "type": "load", "percent": 10 }],
    "buildHelpBonusSeconds": 5,
    "requires": [{ "buildingId": "hall", "level": 3 }],
    "power": 350,
}
```

`protected` amounts can't be taken by a base that attacks this one (see [Attacking bases](attacking-bases.md)); like `storage`, each building's current level counts and they add up. `requires` lists the [requirements](#requirements) that must be met before this level can start (`PREREQUISITE_NOT_MET`). A building with `consumptionPerHour` runs all or nothing: it stops (consuming and producing nothing) while any input is empty, and while every one of its outputs is at its cap, so a full store never wastes inputs. Production is computed in segments: rates hold until a resource empties or fills, then they're recomputed. A starved building restarts at the next settle once its input is above 0.

`grants` holds capacities the engine understands: `marches` (how many marches may be out at once), `marchSize` (the most units in total one march may carry), `buildQueues`, `trainingQueues` and `researchQueues` (how many jobs each queue may run at once; `trainingQueues` counts per training building), and `shield` (while the base's total is above 0, other bases can't attack it; see [Attacking bases](attacking-bases.md)). A base's total is `base.json`'s `grants` plus the grants of its role, each building's current level and each research's current level, like `storage`. `base.json`'s `grants` defaults to `{ "marches": 1 }`, and each queue key in it defaults to 1 whether or not the file sets other keys. If no source sets `marchSize`, marches have no size cap; once any source sets it, the cap is the sum of the sources that do, so existing packs keep working. Unknown keys fail validation. `grantsAt(pack, base, now, extra)` sums every source at a moment, active perks and [beginner protection](attacking-bases.md#beginner-protection) included, and `extra` takes any other source with the same keys that the caller finds active. Everything that asks what a base may do, or whether it is shielded, goes through it.

`rallySize` sums the same way as `marchSize`, but caps all the troops in a [rally](rallies.md) and uses only the leader's grants at start.

`transfers` (default 0) caps outgoing [resource transfers](transfers.md) in flight. `transferLoad` sums like `marchSize` and caps the total resources in one shipment before tax; `transferLoad` [effects](roles.md) scale that sum. `transferIntake` sums the same way and caps what a base may receive on one game day, after tax (see [the daily limit](transfers.md#the-daily-limit)); no effect scales it.

`scouts` caps outgoing [scouts](scouting.md) independently of marches. `scoutDetail` raises the intel level a base can see, and `antiScout` lowers the level its visitors see. All three sum across sources and default to 0.

`rename` permits [base renames](profiles.md). Defaults to `0`; any active source granting `1` enables it, without stacking.

`beginnerProtection` in `base.json` (`{ "seconds": 259200, "untilBuilding": { "buildingId": "hall", "level": 6 } }`) shields new bases until the first of a time, a building level and their own first attack, scout or rally on a base. Without it there is none. See [Beginner protection](attacking-bases.md#beginner-protection).

A building level's optional `modifiers` use the same [combat](combat.md) fields and class validation as [research](research.md). Only the current finished level counts; earlier levels don't stack. Modifiers are fixed at dispatch (at start for a rally leader, at join for each joiner) and read at landing for a defending base. The fight filters them by `when`.

A building level's optional `effects` are the [effects](roles.md) roles and VIP have, from the same fixed set. Like `grants`, only the current finished level counts, and each built copy of a building counts at its own level.

A unit trains in `trainedIn`, of which at least one slot must be at level 1 or higher, and `requires` lists the [requirements](#requirements) that must be met before training can start (`PREREQUISITE_NOT_MET`). Training `count` units deducts `count × trainCost` up front and takes `count × trainSeconds`; every unit arrives at once when the job ends. A building level can set `trainCapacity`, the most units one job may hold when that building is a unit's `trainedIn` (`TRAINING_CAPACITY_EXCEEDED` above it). The built [slots](building-slots.md) of the building add up their levels' `trainCapacity`, and a built slot whose level has none lifts the limit; unbuilt slots count for nothing, and different buildings never share capacity. The capacity is checked when a job starts, with the slots built by then: a job keeps its count when a slot is built later. Training is separate from the build queue, and each building that units are `trainedIn` has its own training queue, however many of its slots are built: it runs up to `trainingQueues` jobs at once (`TRAINING_BUSY` when full), so a busy building must finish its batch before it starts another while other training buildings keep working. The build queue runs up to `buildQueues` jobs (`QUEUE_BUSY`). One instance of a building can't be in the build queue twice at once (`ALREADY_QUEUED`); a unit can train in several jobs. A building may have several instances, each with its own level, in [slots](building-slots.md). `stats` is optional; a unit without it can be trained but can't fight (see [Combat](combat.md)). `stats.load` (default 0) isn't a combat stat: it is how much one unit carries home when it plunders a base. `power`, on a unit or a building level, is what it adds to the base's [power](power.md). Upkeep and housing aren't part of the pack.

A [retired](versioning.md#retiring-an-entry) building can't be built or upgraded (`RETIRED`, 409), in any slot: its instances keep their levels and everything those give, still meet `requires`, and an upgrade already queued finishes. A retired unit can't be trained (`RETIRED`); units already trained fight, march and heal as before, and a job already training finishes.

## Requirements

Every list of requirements in a pack has the same shape: `requires` of building levels, [building slots](building-slots.md), units, [research](research.md) levels, [events](events.md) and [quests](quests.md), a quest step's `reach`, and `requires.levels` of [store offers](store.md), [products](receipts.md) and [chat](chat.md) channels.

```json
[
    { "buildingId": "hall", "level": 5 },
    { "buildingId": "mine", "level": 3, "count": 2 },
    {
        "anyOf": [
            { "buildingId": "barracks", "level": 3 },
            { "researchId": "research-a", "level": 1 }
        ]
    }
]
```

- `{ buildingId, level }` and `{ researchId, level }` are met when the base has that building or research at `level` or higher. Only finished levels count, not ones being built or researched. Any [instance](building-slots.md) of the building can meet it.
- `count` (a whole number from 1, 1 when left out) asks for that many instances of the building at `level` or higher, in any slots: the example needs two mines at level 3 or higher, such as one at 3 and one at 5. It is only for buildings, also inside `anyOf`.
- `{ "anyOf": [...] }` is met when at least one of its options is. It needs at least two options, each a building or research level; an `anyOf` can't contain another.
- Every entry in the list must be met. The example needs the hall, two mines, and either the barracks or the research.

Boot rejects unknown ids and unknown keys, also inside `anyOf`, and a `count` above the building's number of slots (1 for a building without `slots`). It also rejects every slot and level that no base could ever build. Boot starts from a new base (slot 0 of each building at its `startingLevel`, everything else at 0), makes every upgrade whose requirements are met, by requirements alone, until none is left, and reports every slot that stays below its building's last level and every research that stays below its last one, at each entry of its next upgrade's `requires` that is still unmet. Every slot is checked on its own: slot 0 starting past a level through `startingLevel` doesn't show that the other slots can reach it. So a level can't need itself or a higher level of its own building or research, two levels can't wait for each other (A needs B, and B needs A), an entry can't ask for a level above a building's last one, and a level can't need more instances than could ever be built before it. An `anyOf` needs one option that can be reached. Requirements of units, events, quests, offers, products and chat aren't checked this way: check that they can be met.

Where the API lists `unmet` requirements, it returns the entries as the pack wrote them, so an unmet `anyOf` comes back whole, and an entry keeps its `count` if it has one. An entry without `count` comes back without it.
