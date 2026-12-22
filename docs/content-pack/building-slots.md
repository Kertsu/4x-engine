# Building slots

A building can have several instances, each with its own level: three mines, two barracks. A pack allows them with `slots`, one entry per instance a base may build, numbered from 0.

```jsonc
// buildings.json (one building)
{
    "id": "barracks",
    "startingLevel": 1,
    "levels": [{ "buildSeconds": 60 }, { "buildSeconds": 120 }],
    "slots": [{}, { "requires": [{ "buildingId": "barracks", "level": 5 }] }, {}],
}
```

A building without `slots` has one open slot and works as before. `slots` needs at least one entry; an entry is `{}` or `{ "requires": [...] }`, a list of [requirements](README.md#requirements) in the shape every list has. Every slot shares the building's `levels`. `startingLevel` applies to slot 0 only: the other slots start unbuilt.

## Building one

`POST /bases/:id/builds` takes `{ buildingId, slot }`. A slot is built when its level is 1 or higher, and building it is its upgrade from 0 to 1, at level 1's cost and time. Slots can be built in any order.

- `slot` is a whole number from 0. A building with one slot may leave it out; one with several answers `400 SLOT_REQUIRED` without it. A slot the pack doesn't have is `400 UNKNOWN_SLOT`.
- A slot's own `requires` counts only for its upgrade from 0 to 1, together with level 1's `requires`: both must be met (`PREREQUISITE_NOT_MET`). Later levels need only their own `requires`.
- Different slots can be upgraded at once, as far as the `buildQueues` grant allows (`QUEUE_BUSY`). One slot can't be in the queue twice (`ALREADY_QUEUED`); another slot of the same building can.

A request with several faults gets the first of: `UNKNOWN_BUILDING`, `SLOT_REQUIRED` or `UNKNOWN_SLOT`, `QUEUE_BUSY`, `ALREADY_QUEUED`, `MAX_LEVEL_REACHED`, `PREREQUISITE_NOT_MET`, then what it can't pay.

A finished build raises only its own slot and records the [`building.upgraded`](events.md#facts) fact with that `slot`. Builds that finish at the same instant apply in the order they were queued, whichever their slot, so the same base always comes out the same. A requirement that one of them meets, such as an event's or a quest's, counts for the ones applied after it.

## Requirements naming the building itself

A slot may require its own building, which any other instance meets: the second barracks above can be built once one barracks is at level 5. A slot's own instance can't meet it, since the slot is at 0 then. With `count`, a slot or a level can ask for several instances: `{ "buildingId": "barracks", "level": 2, "count": 2 }` on level 3 lets one barracks rise to 3 once two are at level 2 or higher, and the one rising counts as one of them.

Boot rejects every slot and level that could never be built from a new base, as [requirements](README.md#requirements) describe: slot 2 of three that needs three barracks, a slot that needs its own building above the last level or when no other slot could be built first, or a level that needs two instances at level 2 when the second slot needs that level first. Only slot 0 starts at `startingLevel`, and each slot must be able to reach the last level on its own: a level 2 that needs two instances at level 2 is refused even when slot 0 starts at 2. A `count` above the building's number of slots is rejected anywhere.

## Everything else counts every instance

[Requirements](README.md#requirements) are met by any instance at the level asked for. Production, consumption, storage, `protected`, grants, modifiers, effects and the build help bonus add up over the built instances, each at its own level.

Training and hospitals pool their slots. A unit trains if any instance of its `trainedIn` building is built, and one job may hold the `trainCapacity` of every built instance together (no limit if one of them has none); a second barracks adds capacity but no queue. Hospitals add up the capacity of every built instance, while the `woundedPercent` of one building is its highest instance's (see [Wounded and hospitals](wounded-and-hospitals.md) and [training](README.md)).

## When the pack changes

A base saved before its pack gained slots reads the slots it doesn't have as unbuilt, with no migration: building slot 2 of `[5]` gives `[5, 0, 1]`. A patch [can't take slots away](versioning.md#lists-only-grow). Instances in slots a pack no longer has, such as one that lost them before the server checked this, keep their levels and still count, also towards a requirement's `count`, but can't be upgraded (`UNKNOWN_SLOT`). Boot checks `count` and what can be reached against the slots the pack has now, so such a base may meet a `count` sooner than a new one.

## In the base view

The [base view](../getting-started.md#api) shows `buildings` as `{ buildingId: [level, …] }` with one level per slot of the pack (0 for an unbuilt one), followed by any instance in a slot the pack no longer has. `slotsUnlocked` is `{ buildingId: [true | false, …] }`, one entry per entry of `buildings`: true for a built slot, and for an unbuilt one whose own `requires` and level 1's are met now. Costs and queues aren't part of it. A client draws a slot that is false as locked, and finds why in the slot's `requires` and level 1's, from the pack. Every unbuilt slot of a [retired](versioning.md#retiring-an-entry) building is false. Jobs in `buildQueue` carry their `slot`.

Alliance [build help](alliances.md#build-help) names the slot of the upgrade as a build does.
