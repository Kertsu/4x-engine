# Wounded and hospitals

A building level can set `hospital: { capacity, woundedPercent }`. Like `storage`, the current level of every built [slot](building-slots.md) counts and the capacities add up. A building's `woundedPercent` is its highest built slot's, so a second slot adds room but not a higher rate; the percents of different hospital buildings add up, capped at 100. The base's `hospitalCapacity` [effects](roles.md), from its role, VIP level, buildings and research, scale the capacity summed over every slot of every building, once: `floor(capacity × (100 + Σ percent) / 100)`, never below 0. No effect changes `woundedPercent`. A pack without `slots` gets the same numbers as before, since one slot is its own highest. `GET /bases/:id` shows that total as `hospitalCapacity`. A pack with no `hospital` keeps every combat loss permanent, exactly as before.

Whenever the base loses units in a fight, `woundedPercent` % of each unit's losses, rounded down, are wounded instead of killed, while the hospital has room: `capacity` is the most wounded the base holds at once, and filling goes in unit-id order. The rest die. If the capacity drops below the wounded already there, they stay; only new wounded find no room. Wounded units are kept in `base.wounded`; they don't fight, march or defend.

Every fight counts, and the hospital is the base's own, read when the wounded reach it, with the levels and effects the base has at that moment:

- A march's losses (against a spawn, a base or at a node, whether it attacked or held the node) come home with the survivors at `returnsAt`, and are admitted then.
- A garrison's losses are admitted when the attack lands, with the host's levels and effects at that moment, however late the landing is processed.
- A [reinforcement](reinforcements.md)'s losses at its host come home with it and are admitted by the sender's hospital at `returnsAt`, even when it was wiped out.
- A [rally](rallies.md) has separate losses and return times per owner. Each owner uses their own hospital capacity and wounded rate on return.

A node fight's losses are the march's `result` from replaying the node's rows, so its wounded are the same whichever base is read first. The `march.<outcome>` and `base.attacked` reports carry `wounded` (`{ unitId: count }`) when any unit was admitted; it's left out otherwise.

## Healing

`POST /bases/:id/heal` with `{ unitId, count }` heals wounded units as a queue job, like training: it costs `heal.costPercent` % of `count × trainCost`, rounded up per resource, takes `heal.timePercent` % of `count × trainSeconds`, rounded up to whole seconds, and the units rejoin `units` when it ends, lazily. Both percents are set in `base.json` (`"heal": { "costPercent": 50, "timePercent": 50 }`, the defaults). One heal job runs at a time (`HEAL_BUSY`), and healing units keep their hospital room until they are done. Healing more than are wounded is `INSUFFICIENT_WOUNDED`; an unknown unit or a bad count fail as for training. A speed-up item with `queue: "heal"` or `"any"` shortens a heal job, with the target `{ queue: "heal", index: 0 }`.

The engine treats `"knight"`, `"food"` and `"barracks"` as opaque ids. Balance changes are pack edits and ship without a client update.
