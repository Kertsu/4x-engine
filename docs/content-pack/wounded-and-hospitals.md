# Wounded and hospitals

A building level can set `hospital: { capacity, woundedPercent }`. Like `storage`, each building's current level counts and they add up; the percent is capped at 100. A pack with no `hospital` keeps every combat loss permanent, exactly as before.

Whenever the colony loses units in a fight, `woundedPercent` % of each unit's losses, rounded down, are wounded instead of killed, while the hospital has room: `capacity` is the most wounded the colony holds at once, and filling goes in unit-id order. The rest die. Wounded units are kept in `colony.wounded`; they don't fight, march or defend.

Every fight counts, and the hospital is the colony's own, read when the wounded reach it:

- A march's losses (against a spawn, a colony or at a node, whether it attacked or held the node) come home with the survivors at `returnsAt`, and are admitted then.
- A garrison's losses are admitted when the attack lands.
- A [reinforcement](reinforcements.md)'s losses at its host come home with it and are admitted by the sender's hospital at `returnsAt`, even when it was wiped out.
- A [rally](rallies.md) has separate losses and return times per owner. Each owner uses their own hospital capacity and wounded rate on return.

A node fight's losses are the march's `result` from replaying the node's rows, so its wounded are the same whichever colony is read first. The `march.<outcome>` and `colony.attacked` reports carry `wounded` (`{ unitId: count }`) when any unit was admitted; it's left out otherwise.

## Healing

`POST /colonies/:id/heal` with `{ unitId, count }` heals wounded units as a queue job, like training: it costs `heal.costPercent` % of `count × trainCost`, rounded up per resource, takes `heal.timePercent` % of `count × trainSeconds`, rounded up to whole seconds, and the units rejoin `units` when it ends, lazily. Both percents are set in `colony.json` (`"heal": { "costPercent": 50, "timePercent": 50 }`, the defaults). One heal job runs at a time (`HEAL_BUSY`), and healing units keep their hospital room until they are done. Healing more than are wounded is `INSUFFICIENT_WOUNDED`; an unknown unit or a bad count fail as for training. A speed-up item with `queue: "heal"` or `"any"` shortens a heal job, with the target `{ queue: "heal", index: 0 }`.

The engine treats `"knight"`, `"food"` and `"barracks"` as opaque ids. Balance changes are pack edits and ship without a client update.
