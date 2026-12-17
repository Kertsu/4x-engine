# Attacking bases

A march can target another base instead of a spawn: `POST /bases/:id/marches` with `{ baseId, army }`. Sending works as for a spawn (limits, units leave at once, recall), and travel is measured from centre to centre. The march has `targetBaseId` and its anchor tile as `target`; `spawnId`, `encounterId` and `level` are null. An unknown base, or the sender itself, is `UNKNOWN_BASE` (400), a base on another [world's map](worlds.md#maps) is `DIFFERENT_MAP` (409), and a base in the sender's alliance is `ALLIED_TARGET` (409). An attack already on its way is judged again when it lands: if the two bases are in the same alliance at `arrivesAt` (see [Alliances](alliances.md)), it gets `{ "outcome": "no-target" }` exactly as under a shield. Joining at the very moment it lands is too late, and leaving before it lands lets it fight. `GET /map?worldId=` lists the id and tile of every base on that world's map so players can pick one.

Solo attack dispatch locks both bases in id order before settling the attacker. The attack row references the defender, so taking that lock up front avoids a reverse lock order against other cross-base writes.

## When it lands

At `arrivesAt` the attacker's army fights the defender's garrison (see [Formations and the garrison](map-encounters-marches.md#formations-and-the-garrison)) at that moment, with any allied troops stationed there (see [Reinforcements](reinforcements.md#defending)). Garrison losses die, like the attacker's, except those wounded (see [Wounded and hospitals](wounded-and-hospitals.md)). If the attacker wins, its survivors plunder: their carrying capacity is the sum of their `load`, raised by the attacker's `load` [effect](roles.md), and they take the same share of each regular resource the defender holds above its `protected` amounts, rounded down, until that capacity is full or nothing unprotected is left. [Premium resources](README.md#resources) are never taken or counted when dividing the loot. The defender loses the loot at once; the attacker adds it at `returnsAt`, up to its storage caps, like a spawn reward. A draw or loss takes nothing.

## Base rallies

A [rally](rallies.md) can target a base. Starting uses the same ally and shield checks as a solo attack. Starting or joining a base rally ends the sender's shield perks. The target cannot join its own attack. At arrival the leader and target are checked again for alliance and the target for a shield; an invalid landing is `no-target` for all participants.

The defender sees one incoming rally from start, with a live gathering roster and a fixed launch roster; a cancellation or recall removes it from view. Army sizes are hidden. A rally that lands files one `base.attacked` report with the participant base ids. A cancelled rally files no defender report.

On a win, plunder uses the combined carrying capacity of all surviving attackers, using each owner's snapshotted role load bonus. For each resource, divide the amount taken by the owners' shares of capacity and round down, giving the remainder to the leader. Each participant gets their own result and loot in `march.fought` when they return, and their own storage and hospital caps apply.

## What is snapshotted and what is read at the fight

The attacker's side is fixed when the march is sent: its army, its modifiers (buildings, research, role and active perks then) and its `load` effect percent are written with the attack. The defender's side is read from the defender's own state at landing: the garrison (ticked formations, units at home), its building and research levels, role and active perks, and its resources and `protected` amounts. The host uses its `defending`, `always` and `garrisoning` modifiers, even when it defends alone. Builds and research that finish by landing count on defense, even if they were still under way at dispatch.

## Reports

The defender's `profiles` records the attacking base or rally roster and any reinforcing defenders at landing. An attacking march's return report includes the target base's [identity at return](profiles.md#public-display).

The defender gets a `base.attacked` report at `arrivesAt` with payload `{ marchId, attackerBaseId, result, lost }`, where `lost` is the loot taken. Allied losses are listed in `allyLosses` when allies defended. A rally adds `rallyId` and `participantBaseIds`. Each attacker gets the usual `march.fought` report at `returnsAt` with `targetBaseId` set, and its `reward` is the loot actually added. For solo attacks the fight result is the same on both sides, with the loot also in `result.loot`.

## Lazy, deterministic resolution

Nothing ticks, and nothing about the defender is copied when the march is sent other than the attack itself. When a march is sent at a base, the server writes an attack row on the defender (`base_attacks`), as it writes a spawn arrival. The defender lists the attacks not yet landed as `incoming`, and settling it lands each one whose `arrivesAt` has passed, in time order, after the defender's own changes due at the same moment (builds, training, returns), with ties broken by march id. The first save of the defender past a landing also stores that attack's result in its row, once.

The attacker's march result is the defender's state at the landing, so settling the attacker works it out (`settleWith` in core): if the defender has stored the result, that is used. If not, the defender hasn't been saved past the landing, so its stored state is from before it and the server replays the defender up to `arrivesAt`, without saving, to find the result. The defender's state at that moment depends on its own marches only through their returns before then, and a march returns strictly after it arrives, so that replay only ever looks further back in time and always ends. Every input is recorded before the moment it affects, and combat is pure, so whichever base is read first, every reader gets the same result. `GET /bases/:id` stays read-only for both sides.

**Two bases attacking each other** at the same moment both resolve: each attack meets the garrison left at home while the other base's own march is out, so neither depends on the other's landing. In general **a base whose marches are out** defends only with the units at home: marching units are away until their march returns, and a return due at the same moment as an attack lands first.

## Shields

A base whose `shield` grant is above 0 can't be attacked: sending to it fails with `TARGET_SHIELDED` (409). A shield normally comes from a perk (`"grants": { "shield": 1 }`), so it lasts the perk's `seconds`, but any grant source works. Marches already on their way are judged when they land: if the defender is shielded at `arrivesAt`, even by a shield used after the march was sent, the attack gets `{ "outcome": "no-target" }`, nothing is fought or taken, every unit comes home, and the defender still gets a `base.attacked` report with that result and `lost: {}`. A shield that has ended by the landing doesn't count. Sending an attack ends the sender's own shield perks at once, so a shield can't cover a base that is attacking; shields from other sources (a building, research or role) stay.

A solo recall before arrival deletes the attack row in the same transaction. A rally recall is replayed from the rally row instead. Attack rows are pruned once all sides have saved past them (see [Pruning arrival rows](pruning.md)).
