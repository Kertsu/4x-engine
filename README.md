# 4x-engine

A reusable backend for mobile 4X / colony-builder games. The engine knows how a 4X game works: resources, buildings, timers, units, marches and events. It doesn't know which game it runs. Each game supplies a **content pack**, a folder of JSON that names the units, buildings and resources and holds the numbers. A new game is a new pack plus its own art and client, not a fork of this repo.

## Principles

- **Generic core, game content as data.** Engine code uses only generic nouns (player, colony, resource, building, timer, queue, unit, role, encounter, march, tile, event, reward). A species, biome or theme name in engine code is a bug.
- **Packs are validated at startup.** Every pack file is checked against a Zod schema when the server boots. A broken pack stops the boot, and no player ever sees it.
- **New behaviour is a named feature.** If the data can't express something, the engine gains a small generic feature (`heal`, `stun`, `aura`) that packs switch on. It never gains `if (unit === "knight")`.
- **The server is authoritative.** Time, resources, combat and purchases are decided on the server. The client sends intents and displays results.
- **Timers are lazy.** A timer stores `startedAt` and `endsAt`, and its state is computed when it is read. Production works the same way: `stored + rate × elapsed`, capped. Nothing ticks every second.

## Content pack

```
content/<game>/
  resources.json   buildings.json   units.json   classDamage.json   encounters.json   map.json   colony.json   research.json   items.json   roles.json   events.json
```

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
}
```

```jsonc
// buildings.json (one level of a building): levels[i] describes level i + 1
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
    "buildHelpBonusSeconds": 5,
    "requires": [{ "buildingId": "hall", "level": 3 }],
}
```

`protected` amounts can't be taken by a colony that attacks this one (see Attacking colonies); like `storage`, each building's current level counts and they add up. `requires` lists settled building levels needed before this level can start. A level can't require its own building at that level or higher. A building with `consumptionPerHour` runs all or nothing: it stops (consuming and producing nothing) while any input is empty, and while every one of its outputs is at its cap, so a full store never wastes inputs. Production is computed in segments: rates hold until a resource empties or fills, then they're recomputed. A starved building restarts at the next settle once its input is above 0.

`grants` holds capacities the engine understands: `marches` (how many marches may be out at once), `marchSize` (the most units in total one march may carry), `buildQueues`, `trainingQueues` and `researchQueues` (how many jobs each queue may run at once; `trainingQueues` counts per training building), and `shield` (while the colony's total is above 0, other colonies can't attack it; see Attacking colonies). A colony's total is `colony.json`'s `grants` plus the grants of its role, each building's current level and each research's current level, like `storage`. `colony.json`'s `grants` defaults to `{ "marches": 1 }`, and each queue key in it defaults to 1 whether or not the file sets other keys. If no source sets `marchSize`, marches have no size cap; once any source sets it, the cap is the sum of the sources that do, so existing packs keep working. Unknown keys fail validation. `grantsFor(pack, colony, extra)` sums every source, and `extra` takes any other source with the same keys that the caller finds active (a perk or an item, say), so a new source needs no engine change.

A unit trains in `trainedIn`, which must be at level 1 or higher, and `requires` works as it does for buildings. Training `count` units deducts `count × trainCost` up front and takes `count × trainSeconds`; every unit arrives at once when the job ends. A building level can set `trainCapacity`, the most units one job may hold when that building is a unit's `trainedIn`; without it there is no limit. Training is separate from the build queue, and each building that units are `trainedIn` has its own training queue: it runs up to `trainingQueues` jobs at once (`TRAINING_BUSY` when full), so a busy building must finish its batch before it starts another while other training buildings keep working. The build queue runs up to `buildQueues` jobs (`QUEUE_BUSY`). A building can't be in the build queue twice at once (`ALREADY_QUEUED`); a unit can train in several jobs. `stats` is optional; a unit without it can be trained but can't fight (see Combat). `stats.load` (default 0) isn't a combat stat: it is how much one unit carries home when it plunders a colony. Upkeep and housing aren't part of the pack.

### Research

```jsonc
// research.json (one entry); the file is optional
{
    "id": "research-a",
    "tab": "tab-a",
    "levels": [
        {
            "cost": { "food": 400 },
            "researchSeconds": 600,
            "requires": [
                { "buildingId": "hall", "level": 2 },
                { "researchId": "research-b", "level": 1 },
            ],
            "grants": { "marches": 1, "researchQueues": 1 },
            "modifiers": [{ "stat": "atk", "percent": 10, "when": "attacking" }],
            "buildHelpBonusSeconds": 10,
        },
    ],
}
```

`levels[i]` is level i + 1. Starting a level deducts its `cost` and takes `researchSeconds`; it finishes lazily, like a build. `requires` lists settled building and research levels (a level can't require its own research at that level or higher). The research queue runs up to `researchQueues` jobs at once (`RESEARCH_BUSY`), and the same research can't be queued twice (`ALREADY_QUEUED`). Finished research files no report. `tab` is an optional, opaque group id for clients that show research in tabs, each holding a tree; the engine ignores it. A tree is expressed through `requires`, and gating a tab or the whole screen behind a research building is done by listing that building in each level's `requires`. Layout (icons, positions) belongs to the client.

Like a building, a research counts only its current level: its `grants` add to the colony's, and its `modifiers` (same shape as `resolveCombat`'s) apply to the colony's units when they fight: on its marches, and when it defends against another colony. Its optional `buildHelpBonusSeconds` adds to each alliance build help the colony receives (see Alliances).

### Items

```jsonc
// items.json (one entry); the file is optional
{ "id": "item-a", "effect": { "type": "resources", "amounts": { "food": 500 } } }
```

An item is an id plus one `effect` from a fixed set the engine understands; an unknown `type` fails validation, like an unknown `grants` key. Each colony has an inventory `{ itemId: count }`; counts never go below 0. Using an item spends `count` of them (default 1) and applies the effect `count` times; every item asked for is spent, even if part of the effect is wasted (resources past a cap, say). Without enough items it fails with `INSUFFICIENT_ITEMS` and spends nothing. A `count` that isn't a positive integer is `INVALID_COUNT`, and an id the pack doesn't have is `UNKNOWN_ITEM`.

| Effect      | Fields                                                                      | Using it                                                                                   |
| ----------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `resources` | `amounts`                                                                   | Adds `amounts`, up to the storage caps.                                                    |
| `speedup`   | `seconds`, `queue` (`build`, `training`, `heal`, `research` or `any`)       | Ends one running job in `queue` `seconds` sooner, but no earlier than now.                 |
| `perk`      | `seconds`; optional `group`, `grants`, `modifiers`, `buildHelpBonusSeconds` | Starts a timed perk. At least one grant, combat modifier, or build help bonus is required. |

A speed-up needs a `target`, `{ queue, index }`: the queue (`build`, `training`, `heal` or `research`) and the job's index in that queue's list, oldest first. A missing target, an index with no job or a queue the item doesn't cover is `INVALID_TARGET`. Using `count` speed-ups at once ends the job `count × seconds` sooner, still no earlier than now, and spends all of them even if fewer would have done. Only `endsAt` changes, and completion stays lazy: a job whose new end is now finishes at once, and any other finishes at the next settle after it.

A perk is stored as `{ itemId, startedAt, endsAt }`. While it is active its `grants` (same keys as a building's) go to `grantsFor` through `extra`, and its `modifiers` (same shape as research's) are added to the attacker modifiers copied onto a march when it is sent, so a perk that ends while the march is out still counts for its fight, and spawn replay never needs the sender's perks. Expiry is lazy: an expired perk is ignored on read and dropped by the next settle that saves. Perks are identified by `group`, which defaults to the item id: using a perk while one of the same group is active doesn't stack or extend it, it restarts it, replacing the old one with `endsAt = now + seconds`. An 8-hour perk used at 04:00 ends at 12:00; used again at 09:00, it ends at 17:00. A perk can only be used one at a time (`count` above 1 is `INVALID_COUNT`), since more would only restart it. Give different sizes of one perk the same `group` so they replace each other. If a perk's grant ends while jobs it made room for are running, they finish; new ones are refused until there is room again.

Building levels, research levels and units take an optional `itemCost`, `{ itemId: count }`, deducted together with `cost` (per unit for training, like `trainCost`); without enough items the job is refused with `INSUFFICIENT_ITEMS` and nothing is spent.

Items come from encounter rewards (see below). Purchases, a store and trading are not part of the engine yet.

### Roles

```jsonc
// roles.json (one entry); the file is optional
{
    "id": "role-a",
    "grants": { "marches": 1 },
    "modifiers": [{ "stat": "atk", "percent": 50, "when": "attacking" }],
}
```

`effects` (optional) holds role effects from a fixed set the engine understands; an unknown `type` fails validation:

| Effect        | Fields    | What it does                                                                                                                                                                       |
| ------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `load`        | `percent` | The colony's marches carry `percent` % more when they plunder a colony (see Attacking colonies) or gather at a node (see Gathering). Several `load` effects add up; at least -100. |
| `gatherSpeed` | `percent` | The colony's marches gather `percent` % faster at a node (see Gathering). Several add up; at least -100 each, and a march never gathers slower than 1 % of the node's rate.        |

A role is an account class: each colony picks one (`POST /colonies/:id/role`), and the pack names and themes them. A colony starts with no role (`role: null`) and picks one once; switching isn't supported yet (`ROLE_ALREADY_CHOSEN`, 409), and an id the pack doesn't have is `UNKNOWN_ROLE` (400). A role's `grants` add to the colony's like a building level's, and its `modifiers` (same shape as research's) apply to the colony's units in every fight, filtered by their `when`: they are copied onto a march when it is sent, with the research and perk modifiers.

### Combat

`resolveCombat(pack, attacker, defender, modifiers?)` in core takes two armies (`{ unitId: count }`) and returns `winner` (`attacker`, `defender` or `draw`), `rounds` and each side's losses. It is pure and deterministic: no randomness.

- Modifiers are applied first: `{ attacker?, defender? }`, each a list of `{ stat, percent, class?, when? }` (`stat` is `hp`, `atk`, `def` or `speed`; `when` is `always` (default), `attacking` or `defending`). A modifier counts for units of `class` only, if set, and only while its side has that role. Matching percentages add up: `stat × (1 + Σpercent / 100)`, floored at 0 (`INVALID_MODIFIER` if hp reaches 0). The engine doesn't care where a modifier came from. A march carries the modifiers of the colony's research, role and active perks when it was sent (see Shared spawns); a colony that is attacked fights with its own, read when the attack lands (see Attacking colonies).
- Each stack starts with an hp pool of `count × hp`. Units standing = `ceil(pool / hp)`, so a damaged unit still fights.
- Within a round, stacks strike in descending `speed` (default 0). Stacks of equal speed, on either side, strike at once; a stack wiped out before its turn deals no damage.
- A striking stack deals `standing × atk`, split over the enemy stacks by their share of remaining hp. Each target takes `share × classDamage[strikerClass][targetClass] × 100 / (100 + def)`; a missing class or table entry means 1.
- The fight ends when a side has no units standing, or after 20 rounds (a draw). Both sides wiped out, or both armies empty, is a draw; an empty side loses to any army.

`classDamage.json` is optional, e.g. `{ "ranged": { "heavy": 1.2 } }`. Every class in it must be used by some unit.

Every unit in a fight needs `stats` (`UNIT_CANNOT_FIGHT` otherwise). Balance lives in the pack's numbers. Combat is reached through marches.

### Map, encounters and marches

```jsonc
// encounters.json (one entry); the file is optional
{
    "id": "encounter-a",
    "levels": [
        { "army": { "unit-a": 2 }, "reward": { "alpha": 300 }, "items": { "item-a": 1 } },
        { "army": { "unit-a": 5 }, "reward": { "alpha": 600 } },
    ],
}
```

```jsonc
// map.json; the file is optional (default: 100 × 100, 10 s per tile, 2 × 2 colonies, no spawns)
{
    "width": 20,
    "height": 20,
    "secondsPerTile": 10,
    "colonySize": 2,
    "spawns": [
        {
            "id": "spawn-1",
            "encounterId": "encounter-a",
            "level": 1,
            "x": 10,
            "y": 10,
            "respawnSeconds": 300,
        },
    ],
    "nodes": [
        {
            "id": "node-1",
            "resource": "beta",
            "amount": 300,
            "ratePerHour": 3600,
            "x": 6,
            "y": 10,
            "respawnSeconds": 600,
        },
    ],
}
```

An encounter is a hostile army to fight (PvE); each game names and themes its own. `levels[i]` is level i + 1, so the pack sets the max level (15 in one game, 30 in another). Each level's `army` units must exist and have `stats`; `reward` resources and `items` must exist.

The map is a grid of integer tiles, `0 ≤ x < width`, `0 ≤ y < height`. There is no terrain, pathfinding or fog. A **spawn** places one encounter at one level on one tile; its `encounterId` and `level` must exist, its tile must be on the map, and no two spawns share a tile. The spawn list is fixed by the pack. A **node** places `amount` of one `resource` on one tile for marches to gather (see Gathering); its resource must exist, its tile must be on the map, and it can't share a tile with a spawn or another node. Nodes are fixed by the pack too.

**Colony placement.** A colony covers `colonySize` × `colonySize` tiles (default 2 × 2); a spawn covers one tile. The map is cut into blocks of that size, aligned to multiples of `colonySize`, and each colony fills one block, so colonies never partly overlap. If `width` or `height` isn't a multiple of `colonySize`, the leftover strip at the right or bottom edge holds no colony (spawns may still go there). A colony gets its block when it is founded. A hash (FNV-1a) of the colony's id picks a start block in the edge band (the outer 2 rings of blocks, in row-major order); if that block is taken, the colony gets the next free block along the band, and once the band is full, the first free inner block in row-major order. Blocks that hold a spawn, a node or another colony are never used. The same id always gets the same block, and no random state is stored. A colony's `position` is its block's top-left tile. A full map refuses new colonies (`MAP_FULL`, 409). If two colonies are founded at the same moment and want the same block, a unique constraint makes one of them fail with `CONFLICT`, and that request can be retried.

**Marches.** A march targets a spawn. Sending one takes the units out of the colony at once; at most `marches` (see `grants`) can be out together (`MARCH_LIMIT_REACHED`), and one march carries at most `marchSize` units in total, if a cap is set (`MARCH_SIZE_EXCEEDED`). One-way travel time is the straight-line distance from the colony's centre to the spawn × `secondsPerTile`, rounded up to whole seconds (at least 1). `arrivesAt` is `startedAt` plus one leg, and `returnsAt` is one more leg after that. Encounters have no `travelSeconds`: distance is the only source of travel time. At `returnsAt` survivors rejoin the colony and, on a win, the spawn's level reward is added up to the storage caps and its `items` go to the inventory (a draw, a loss or no target gives nothing). Losses die, except those wounded (see Wounded and hospitals). The phase is `outbound`, `returning` or `done`, computed on read. The last 5 returned marches stay on the colony; the report inbox below keeps a longer history.

**Formations and the garrison.** A colony has one formation per march slot, so `marches` (see `grants`) sets how many. A formation is a saved line-up, `{ army, defends }`, set with `PUT /colonies/:id/formations/:slot` (slots are 0-based; a slot at or past `marches` is `UNKNOWN_FORMATION`, 400). Its army is checked like a march's but may be empty, and may name more units than the colony has. Units have no fixed slot: they stay in the colony's `units` pool, and a formation only says how many of each would go. The **garrison**, the army that defends the colony when another colony attacks it, is worked out when the attack lands: ticked slots (`defends: true`) in slot order, each taking up to its line-up from the units at home that an earlier slot hasn't taken. Units on a march are not at home, and units in no ticked slot don't fight. With no ticked slot, the colony has no garrison. Formations that a lost `marches` grant puts out of range are kept but ignored.

**Depletion and respawn.** A march that wins on arrival depletes its spawn until `arrivesAt + respawnSeconds`. A march that arrives while the spawn is gone doesn't fight: its result is `{ "outcome": "no-target" }` and every unit comes home. This result is generic, so any target that can vanish before a march arrives can reuse it. A loss or draw leaves the spawn up.

**Report inbox.** Each colony has an inbox of reports `{ id, type, at, payload, read }`. `type` is a generic string and `payload` is JSON shaped by it. When a march's return is settled, a `march.fought`, `march.gathered`, `march.no-target`, `march.occupied` or `march.recalled` report is filed with payload `{ marchId, spawnId, encounterId, level, targetColonyId, nodeId, result, reward }` (the fields of the other kinds of target are null), where `reward` is what was actually added after storage caps (`{}` without a win), with any items won under `reward.items` (so no resource may be called `items`). The report's id is the march id and its `at` is the march's `returnsAt`, not the time it was read, so settling the same return twice always gives the same report. The inbox keeps the newest 50 reports (`KEPT_REPORTS`); filing a 51st drops the oldest, read or not.

Settling stays lazy, and `GET /colonies/:id` stays read-only. A report a read would file isn't lost: every write path (builds, training, marches, recall) saves its settled colony, and the reports endpoints settle and save under the colony's row lock when a march has come home since the last save. Whichever settle saves first files the report, with the same id and `at` it would have had anywhere else.

**Recall.** `recallMarch(pack, colony, marchId, now, mode)` brings a march home early. In `walk` mode an outbound march turns around at once and takes as long to come back as it has travelled: `returnsAt = now + (now - startedAt)`. It never arrives: `arrivesAt` becomes the turn-around time, its result is `{ "outcome": "recalled" }`, and every unit comes home with no reward. In `instant` mode the march is home now (`returnsAt = now`), whether outbound (it becomes `recalled` too) or already returning (it keeps its result and reward). Only `walk` is exposed by the API; `instant` is the hook for a future teleport. Recalling a march that is already home, or a march in `walk` mode once it has arrived, fails with `MARCH_NOT_RECALLABLE` (409); an unknown march is `NOT_FOUND`. A recall deletes the march's arrival row in the same transaction. Arrival rows are otherwise append-only, but this one is safe to remove: the march hadn't arrived, so its arrival is still in the future, no reader can have seen an outcome that depends on it, and later replays simply never see it.

**Shared spawns, lazily.** Spawn state is never stored and nothing ticks. When a march is sent, the server writes an arrival row `(spawnId, marchId, arrivesAt, army, modifiers)`, and that row never changes. `modifiers` are the attacker's research modifiers at the moment the march was sent, so research that finishes later never changes the fight, and no reader needs another colony's state to replay it. A spawn's state at any moment comes from replaying its arrivals up to that moment, ordered by `arrivesAt` then march id: an arrival while the spawn is up fights its full army, and a win depletes it. Combat is pure and every arrival is recorded before it happens, so every reader replays the same list and gets the same results, whichever colony is read first. If colony B's player opens the app before colony A's, but A's march arrived first, A still wins and B still finds nothing. A newly sent march always arrives in the future, so it can only change outcomes that haven't happened yet. No locks are needed. Rows no replay can need again are pruned (see Pruning arrival rows).

### Attacking colonies

A march can target another colony instead of a spawn: `POST /colonies/:id/marches` with `{ colonyId, army }`. Sending works as for a spawn (limits, units leave at once, recall), and travel is measured from centre to centre. The march has `targetColonyId` and its anchor tile as `target`; `spawnId`, `encounterId` and `level` are null. An unknown colony, or the sender itself, is `UNKNOWN_COLONY` (400), and a colony in the sender's alliance is `ALLIED_TARGET` (409). An attack already on its way is judged again when it lands: if the two colonies are in the same alliance at `arrivesAt` (see Alliances), it gets `{ "outcome": "no-target" }` exactly as under a shield. Joining at the very moment it lands is too late, and leaving before it lands lets it fight. `GET /map` lists every colony's id and tile so players can pick one.

**When it lands.** At `arrivesAt` the attacker's army fights the defender's garrison (see Formations and the garrison) at that moment. Garrison losses die, like the attacker's, except those wounded (see Wounded and hospitals). If the attacker wins, its survivors plunder: their carrying capacity is the sum of their `load`, raised by the attacker's role `load` effect, and they take the same share of every resource the defender holds above its `protected` amounts, rounded down, until that capacity is full or nothing unprotected is left. The defender loses the loot at once; the attacker adds it at `returnsAt`, up to its storage caps, like a spawn reward. A draw or loss takes nothing.

**What is snapshotted and what is read at the fight.** The attacker's side is fixed when the march is sent: its army, its modifiers (research, role and active perks then) and its role's load percent are written with the attack. The defender's side is read from the defender's own state at the moment of landing: the garrison (ticked formations, units at home), its research levels, role and perks active then, and its resources and `protected` amounts. Combat modifiers apply by their `when`, so a defender's `defending` and `always` modifiers count and its `attacking` ones don't. A research finishing or a perk used after the attack was sent still counts if it happens before the landing; anything after the landing doesn't.

**Reports.** The defender gets a `colony.attacked` report at `arrivesAt` with payload `{ marchId, attackerColonyId, result, lost }`, where `lost` is the loot taken. The attacker gets the usual `march.fought` report at `returnsAt` with `targetColonyId` set, and its `reward` is the loot actually added. The fight result is the same on both sides, with the loot also in `result.loot`.

**Lazy, deterministic resolution.** Nothing ticks, and nothing about the defender is copied when the march is sent other than the attack itself. When a march is sent at a colony, the server writes an attack row on the defender (`colony_attacks`), as it writes a spawn arrival. The defender lists the attacks not yet landed as `incoming`, and settling it lands each one whose `arrivesAt` has passed, in time order, after the defender's own changes due at the same moment (builds, training, returns), with ties broken by march id. The first save of the defender past a landing also stores that attack's result in its row, once.

The attacker's march result is the defender's state at the landing, so settling the attacker works it out (`settleWith` in core): if the defender has stored the result, that is used. If not, the defender hasn't been saved past the landing, so its stored state is from before it and the server replays the defender up to `arrivesAt`, without saving, to find the result. The defender's state at that moment depends on its own marches only through their returns before then, and a march returns strictly after it arrives, so that replay only ever looks further back in time and always ends. Every input is recorded before the moment it affects, and combat is pure, so whichever colony is read first, every reader gets the same result. `GET /colonies/:id` stays read-only for both sides.

**Two colonies attacking each other** at the same moment both resolve: each attack meets the garrison left at home while the other colony's own march is out, so neither depends on the other's landing. In general **a colony whose marches are out** defends only with the units at home: marching units are away until their march returns, and a return due at the same moment as an attack lands first.

**Shields.** A colony whose `shield` grant is above 0 can't be attacked: sending to it fails with `TARGET_SHIELDED` (409). A shield normally comes from a perk (`"grants": { "shield": 1 }`), so it lasts the perk's `seconds`, but any grant source works. Marches already on their way are judged when they land: if the defender is shielded at `arrivesAt`, even by a shield used after the march was sent, the attack gets `{ "outcome": "no-target" }`, nothing is fought or taken, every unit comes home, and the defender still gets a `colony.attacked` report with that result and `lost: {}`. A shield that has ended by the landing doesn't count. Sending an attack ends the sender's own shield perks at once, so a shield can't cover a colony that is attacking; shields from other sources (a building, research or role) stay.

A recall before arrival deletes the attack row in the same transaction, exactly as it does a spawn arrival: the attack never lands. A send writes its attack row more than a second before it can land (travel is at least 1 s), so a save of the defender can't pass the landing without seeing it. Attack rows are pruned once both sides have saved past them (see Pruning arrival rows).

### Gathering

A march can gather at a node instead: `POST /colonies/:id/marches` with `{ nodeId, army }` (`UNKNOWN_NODE`, 400, for an id the pack doesn't have). Sending works as for a spawn (limits, units leave at once, travel), and the march has `nodeId` and the node's tile as `target`.

**On the node.** The first march to arrive takes the node and gathers its resource at `ratePerHour`, raised by the sender's role `gatherSpeed` effect, until it carries all it can or the node runs dry, then leaves and walks home one leg. What it can carry is `carryCapacity` of its units: the sum of their `load`, raised by the sender's role `load` effect. Gathered is `min(capacity, left in the node, rate × time on the node)`, rounded down when it leaves. While it gathers the march has phase `gathering`, no `result`, and a `returnsAt` that is an estimate: a fight or a recall can change it. At `returnsAt` it adds what it gathered, up to the storage caps, and files a `march.gathered` report whose `result` is `{ outcome: "gathered", gathered, losses }` and whose payload has `nodeId`.

**One pool per node.** Every march draws on the same `amount`. The pool only loses what marches carry away; once that empties it, the node refills to `amount` `respawnSeconds` after the march left, and until then a march that arrives finds `{ "outcome": "no-target" }` and comes home. A node a march left partly full stays as it is.

**Two marches on one node fight.** A march that arrives while another colony's march holds the node fights its survivors, with each side's snapshotted modifiers (the arriving march attacks). If it wins, it takes the node and starts gathering with its own survivors, and the loser leaves with what it had gathered, up to what its survivors can carry; whatever it can't carry stays in the node. A fight is only won once the other side has no units standing, so today a beaten holder has no survivors and carries nothing (`gathered: {}`); the rule matters once combat lets a side lose with units left. A loss or draw sends the arriving march home with a `march.fought` report; the holder keeps the node and what it had, as far as its survivors can carry, and goes on gathering. Losses die, except those wounded (see Wounded and hospitals). A march that arrives while a march of its own colony, or of a colony in the same alliance at that moment (see Alliances), holds the node doesn't fight: it gets `{ "outcome": "occupied" }` and comes home. Alliance is judged at the arrival, not when the march was sent, so joining while a march is on its way lets it share, and leaving makes it fight.

**Attacking a gatherer.** To attack another colony's gathering march, send a march to its node: the fight above is the attack, and a winner takes the node and gathers. A colony's shield covers only the colony, not its marches on nodes. The holder gets a `march.attacked` report for each fight it defends, dated the fight, with payload `{ marchId, attackerColonyId, nodeId, result, lost }`. `result` is the arriving march's `fought` result, and `lost` is what the holder had gathered but could no longer carry. The report id is the attacker's march id. Like everything on a node, it comes from replaying the node's rows, so it is the same whichever colony is read first. Each fight files it once, even though a gathering march is replayed on every settle.

**Recall.** An outbound march is recalled as usual. A gathering march can also be walked home: it leaves the node now with what it has gathered and takes one leg back; its arrival row gets `recalled_at` set to now, so later replays see it leave then.

**Lazily, like spawns.** Node state is never stored. Sending a march writes an arrival row `(nodeId, marchId, colonyId, arrivesAt, army, modifiers, loadPercent, speedPercent)`, and a node's state at any moment is replayed from its arrivals in `arrivesAt` then march-id order: who holds it, every fight, each march's departure and what it carried, the pool and when it refills. A march's end time is worked out from those rows when it is read, so nothing ticks. Who is allied comes from the membership history of the colonies in those rows. Every row and every membership change is written before the moment it affects (an arrival when the march is sent, a recall at the time of the recall, a join or leave just after the moment it is made), so every reader replays the same list and gets the same results, whichever colony is read first. Rows no replay can need again are pruned (see Pruning arrival rows).

### Wounded and hospitals

A building level can set `hospital: { capacity, woundedPercent }`. Like `storage`, each building's current level counts and they add up; the percent is capped at 100. A pack with no `hospital` keeps every combat loss permanent, exactly as before.

Whenever the colony loses units in a fight, `woundedPercent` % of each unit's losses, rounded down, are wounded instead of killed, while the hospital has room: `capacity` is the most wounded the colony holds at once, and filling goes in unit-id order. The rest die. Wounded units are kept in `colony.wounded`; they don't fight, march or defend.

Every fight counts, and the hospital is the colony's own, read when the wounded reach it:

- A march's losses (against a spawn, a colony or at a node, whether it attacked or held the node) come home with the survivors at `returnsAt`, and are admitted then.
- A garrison's losses are admitted when the attack lands.

A node fight's losses are the march's `result` from replaying the node's rows, so its wounded are the same whichever colony is read first. The `march.<outcome>` and `colony.attacked` reports carry `wounded` (`{ unitId: count }`) when any unit was admitted; it's left out otherwise.

**Healing.** `POST /colonies/:id/heal` with `{ unitId, count }` heals wounded units as a queue job, like training: it costs `heal.costPercent` % of `count × trainCost`, rounded up per resource, takes `heal.timePercent` % of `count × trainSeconds`, rounded up to whole seconds, and the units rejoin `units` when it ends, lazily. Both percents are set in `colony.json` (`"heal": { "costPercent": 50, "timePercent": 50 }`, the defaults). One heal job runs at a time (`HEAL_BUSY`), and healing units keep their hospital room until they are done. Healing more than are wounded is `INSUFFICIENT_WOUNDED`; an unknown unit or a bad count fail as for training. A speed-up item with `queue: "heal"` or `"any"` shortens a heal job, with the target `{ queue: "heal", index: 0 }`.

The engine treats `"knight"`, `"food"` and `"barracks"` as opaque ids. Balance changes are pack edits and ship without a client update.

### Alliances

An alliance is a named group of colonies that don't fight each other. A colony is in at most one. The colony that creates an alliance is its leader; a colony joins only when its request is approved, up to `allianceSize` members if `colony.json` sets it (`ALLIANCE_FULL`, 409, and the request stays; no cap otherwise). A colony in no alliance has at most one pending request (a new one replaces it) and can cancel it; the leader, or a member whose rank has `approveRequests` (see Ranks and titles), can approve or reject it, and any member can list the requests. Requests don't expire. A request goes when the colony joins or founds an alliance, and every request to an alliance goes when it disbands; approving or rejecting one that is gone, or asks another alliance, is `UNKNOWN_REQUEST` (404). Any member can leave. The leader can kick any other member, and a member whose rank has `kick` can kick members of a lower rank (`NOT_PERMITTED`, 409, otherwise; `UNKNOWN_MEMBER`, 400, for a colony that isn't another member). A leader who leaves hands over to the highest-ranked member left, the longest-standing of them on a tie (so the longest-standing member when there are no ranks), and the last member to leave disbands the alliance. The leader can also hand the lead to another member at any time, and that member's rank and title go to the old leader, minus the title. The leader can disband the alliance at once, with no confirmation and no delay. A disband ends every stint, so every member waits out the cooldown, and every request to the alliance goes. The leader can set a description of up to 500 characters (`DESCRIPTION_TOO_LONG`, 400); it starts empty. Anyone else trying these gets `NOT_PERMITTED` (409). If `colony.json` sets `allianceCooldownSeconds`, a colony whose stint ended for any reason (it left, was kicked, or was the last member of a disbanded alliance) can't found an alliance or ask to join one until that many seconds after the end of its latest stint (`ALLIANCE_COOLDOWN`, 409); no wait otherwise. The wait is computed from the stored `leftAt`, so nothing ticks and nothing new is stored. Approval needs no check of its own: a colony with a pending request has been in no alliance since it made the request. Requesting or creating while already in an alliance is `ALREADY_IN_ALLIANCE` (409), and leaving or kicking while in none is `NOT_IN_ALLIANCE` (409). Membership changes lock the alliance's row, so two approvals can't pass the cap together. Every stint of a colony in an alliance is kept with its `joinedAt` and `leftAt` (null while it lasts), dated at the request that made the change, so the past never changes. A stint covers `(joinedAt, leftAt]`: a change takes effect just after the moment it is made, since a read at that moment may already have used the old membership.

**Ranks and titles.** `colony.json` may list `allianceRanks`, lowest first, each `{ id, cap?, permissions?, reward? }`: `cap` is the most members one alliance may have at that rank (no cap if unset), and `permissions` picks from `approveRequests` (approve and reject join requests), `kick` (remove members of a lower rank) and `postAnnouncements` (publish to the alliance feed). It may also list `allianceTitles`, each `{ id, seats, minRank?, reward? }`: a seat, such as an officer post, that the leader gives to at most `seats` members ranked at least `minRank`. The leader is one seat above every rank and can do everything. A new member, and one who rejoins, starts at the lowest rank with no title (`RANK_FULL`, 409, when that rank is at its cap, and the request stays). Only the leader moves another member to a rank (`RANK_FULL` at the cap, `UNKNOWN_RANK`, 400) or gives or takes a title (`RANK_TOO_LOW` below its `minRank`, `TITLE_FULL` when its seats are taken, 409; `UNKNOWN_TITLE`, 400). A member demoted below its title's `minRank` loses the title. Leaving frees the member's rank and title. The member who takes over as leader leaves its rank and title. Rank and title stints are independent of membership history and never affect who was allied when. The engine knows no rank or title names; the client names them. The pack is rejected at load for duplicate rank or title ids, a cap or seat count that isn't a positive whole number, an unknown or repeated permission, or a `minRank` that isn't a rank. With no ranks, the alliance works as described above: the leader can do everything, and other members can do none of it.

**Interval rewards.** A rank or title's optional `reward` is `{ intervalSeconds, resources?, items? }`. Intervals and quantities are positive whole numbers; at least one known resource or item is required. If any seat has a reward, `colony.json` must set `allianceRewardExpirySeconds` to a positive whole number. Each seat earns its fixed payout after every full interval held, counted from when the colony gained that seat. Rank and title payouts stack and their clocks run independently. Changing or losing a seat ends its clock and forfeits the unfinished interval. A completed payout stays claimable, even after leaving, until its own expiry. The leader seat pays nothing. Seats that existed before the feature start their reward clocks at migration, not retroactively.

Nothing ticks or credits rewards automatically. A client lists available payouts and can claim one or all, including any beyond the first page. A claim adds resources up to storage caps (overflow is lost) and adds items to inventory. The credit and claim are saved together, so a payout can never be claimed twice. Maintenance removes closed rank and title stints once no payout they could have earned can still be claimed (`roleStints` in the prune counts). Open stints and membership pruning are unchanged by reward expiry.

**Announcements.** Every current member can read the alliance's feed, including posts from before joining. Leaving or being kicked removes access but does not erase posts. The leader or a member whose rank grants `postAnnouncements` can post. Text is trimmed, must be nonblank, and is limited to 500 Unicode code points. Clients render it as plain text. Each alliance can post once per 60 seconds, shared across all authors. A successful post keeps only the newest 50; nothing expires by age or needs scheduled pruning. Disbanding deletes the feed. Individual posts cannot be edited or deleted.

Clients poll the first page over HTTP, and can pass the returned cursor to read older posts. There is no WebSocket push.

**Build help.** A pack opts in with `"allianceBuildHelp": { "secondsPerHelp": 30, "maxHelpers": 5 }` in `colony.json`; both values must be positive whole numbers. A current member asks for help on one running upgrade using its `buildingId` and `targetLevel`. Other current members of the same alliance can each shorten that upgrade once, regardless of rank, up to the configured cap. A help cannot finish a build before the time it is given. The feed includes capped requests until the upgrade ends, with the count and whether the caller has helped.

Each help saves `secondsPerHelp` plus the requester's `buildHelpBonusSeconds` from current settled levels (one per building and research) and perks active when help is given. Bonuses are positive whole seconds; omission adds zero. Each level sets its full bonus, not an increase from the previous level. Different perk groups stack; perks in the same group replace one another. A perk expiring exactly when help is given doesn't count. A base of 30 seconds plus 10 from research, 5 from a building and 5 from an active perk saves 50 seconds, or 45 after the perk expires. A level finishing or a perk starting, being replaced, or expiring never changes the target timer on its own. Bonuses don't enable build help without `allianceBuildHelp`.

Requests are scoped to the requester's current membership stint. Leaving, being kicked, or disbanding closes the request. A fresh request after joining does not reset the upgrade's helper count or allow repeat help. Completed builds disappear from the feed even before the colony saves; the next save drops their help state with the job. No rewards, training or research help, ticks, or push notifications.

### Pruning arrival rows

Shared state is replayed from append-only rows, so without pruning every march ever sent stays in the database and busy targets get slower to read. Pruning deletes rows no reader can need again, and changes no result. It runs as housekeeping, outside every player request: `PruneService.pruneArrivals` in the application, reached by `POST /maintenance/prune` and, if `PRUNE_INTERVAL_MINUTES` is set, by a timer in the server. Nothing depends on it running: a missed or failed run only leaves rows for the next one, and runs from several servers at once are safe. A row is kept for a margin (`PRUNE_MARGIN_HOURS`, default 24) past the point it is no longer needed, at the cost of a little storage. Every request runs holding a shared lock, and each prune step (one target, or the attack rows) holds it exclusively, so a prune never lands part-way through a read: a request that loaded a march without a result, just before another saved it, finishes before the rows it needs can go. Requests wait only for one such short step.

A row can go only when two things hold. No march without a saved result still replays it: each target's cut is at or before the earliest arrival of any saved march on it with `result` null (`pendingSince`), and before `now - margin`. A player who stops logging in would otherwise hold that cut back forever, so each prune first settles and saves every colony still waiting on something older than the margin (a march without a result, or an attack on it without one), exactly as that player's next request would: the results are the same, only saved sooner. A colony settle adds only its own marches that had no result when it was loaded, so an older own march never comes back into a pruned replay. And the replay from the rows that are left gives every remaining row the same result:

- **Colony attacks.** A row is read by the defender until it stores the result (`incoming` loads only rows without one), and by the attacker's settles until its march has a result (`attackResult`). Once the defender has stored the result and the attacker's saved march has one too, or the attacker no longer keeps that march, neither side can ask for it again, and it goes after the margin. A settle of the defender at an earlier moment, made to resolve another colony's attack, reads its saved marches, so it never asks for an attack its own march has a result for.
- **Spawns.** A spawn's state depends on earlier arrivals only back to the last moment it was up. `spawnPruneBefore` returns the latest arrival time up to the limit at which the spawn was up just before its first arrival then (`SpawnState.restartAt`); rows before it go. A replay from there starts with the spawn up, as the full one does.
- **Nodes.** A node's state depends on earlier arrivals only back to the last moment it was full and nobody held it: a march that left took what it carried, and an emptied node that has refilled is full again. `nodePruneBefore` returns the latest arrival time up to the limit at which the node was like that just before its first arrival then (`NodeState.restartAt`); rows before it go. Every march that fought a holder or held the node after the cut has its row kept, so each `march.attacked` report is replayed as before. The only change to a row, `recalled_at`, is made to a march on the node, which has no result, so its row is never cut. Replays ask who was allied only at the node arrivals they hold and at attacks landing whose result isn't stored yet, so an alliance stint that ended before the earliest of those (and before `now - margin`, and before `now - allianceCooldownSeconds`, so a cooldown never loses the stint it runs from) is deleted too; membership is replayed the same from what is left.

## Project structure

A pnpm workspace. Each module is a package, so an import that breaks the dependency graph fails the build.

| Module                   | Responsibility                                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@4x-engine/core`        | Domain types and rules: production, timers, combat maths. Content-pack schemas, error codes, ports (interfaces) for storage and clock. Pure TypeScript, no I/O. |
| `@4x-engine/persistence` | Drizzle schema, migrations and repositories that implement core's storage ports on Postgres.                                                                    |
| `@4x-engine/application` | One service per feature (colonies, marches, reports, map, alliances, accounts, pruning). Orchestrates core rules and repositories in one unit of work.          |
| `@4x-engine/api`         | Fastify routes, auth, request validation and the error handler.                                                                                                 |
| `@4x-engine/bootstrap`   | The composition root and the only runnable module. Loads config, loads and validates the content pack, wires everything together and starts the server.         |

### Module dependencies

The graph is acyclic.

```
       bootstrap
           |
          api
           |
      application
        /     \
     core <- persistence
```

`core` declares interfaces (repositories, clock). `persistence` and `bootstrap` provide the implementations. Every rule in `core` can be tested without a database.

## Conventions

The layers above stay as they are; these keep the code inside them consistent.

**Layout.** Inside each module, code is grouped by feature, not by kind: `core/src/march/` holds the march model, its errors and its commands, and `api/src/march/` its routes and request schemas. One main type or one group of closely related functions per file, named after it in kebab-case (`pg-colony-repository.ts`, `colony-service.ts`). Each module's `index.ts` is the only entry point other modules import.

| Module        | Per feature                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`        | `<feature>.ts` (model and pure rules), `<feature>-errors.ts`, `<feature>-repository.ts` (the port), `<feature>-commands.ts` (settle, then change) |
| `persistence` | `repository/pg-<feature>-repository.ts`, `mapper/` for row conversions                                                                            |
| `application` | `<feature>-service.ts` (one class, one method per use case), `<feature>-view.ts`                                                                  |
| `api`         | `<feature>-routes.ts`, with the feature's request schemas named `<Action>Request` / `<Thing>Params`                                               |

**Naming.** Names are spelled out: `colony`, `march`, `resourceId`, `repositories`, never `c`, `m`, `rid`, `r`. A `get*` function returns the thing or throws; a `find*` function returns it or null; a `require*` function returns nothing and throws when a rule is broken. Classes take what they use in the constructor as `private readonly` fields.

**Errors.** Each feature declares its codes with `defineErrors` in its own `<feature>-errors.ts`. Every exported operation that can fail says in its doc comment which codes it throws and when ("Throws `QUEUE_BUSY` when every build queue is taken").

**Numbers.** No unexplained literals in rules: name the constant (`MAX_COMBAT_ROUNDS`, `KEPT_REPORTS`) and use the shared helpers in `core/src/shared/` for time (`addSeconds`, `MS_PER_HOUR`), percents (`percentOf`, `withBonus`) and amounts.

**Functions.** A function with more than a few optional inputs takes them as one options object (see `settle`'s `SettleInputs`). Blank lines separate a function's steps: load, check, change, save.

**Commits.** [Conventional Commits](https://www.conventionalcommits.org/) with the module as scope, subject at most 50 characters: `feat(core): ...`, `refactor(persistence): ...`. The body says why in a `Summary:` paragraph, then what in a `Changes:` bullet list. A footer, when there is one, links the work: `Implements <link>` for a feature or task, `Resolves <link>` for an issue or bug. Run `git config core.hooksPath .githooks` once per clone to have the subject checked.

## Stack

TypeScript (Node 24), Fastify, Postgres 17 via Drizzle, Zod. Tests run against a real Postgres in a container.

## Getting started

```bash
pnpm install
pnpm build      # tsc -b over every module, in dependency order
pnpm test       # builds, then unit tests (core) and integration tests (bootstrap)
pnpm check      # oxfmt --check, type-aware oxlint (warnings fail), tsc
pnpm fmt        # format in place; `oxlint --type-aware --fix` applies lint fixes
```

Integration tests start a `postgres:17` container with Testcontainers, so Docker must be running. To use an existing, disposable database instead, set `TEST_DATABASE_URL=postgres://...`.

Run the server against the fixture pack (migrations run on boot):

```bash
DATABASE_URL=postgres://... CONTENT_PACK=./content/fixture pnpm --filter @4x-engine/bootstrap start
```

`AUTH_SECRET` signs dev tokens (default `dev-secret`) and `PORT` defaults to 3000. `MAINTENANCE_TOKEN` enables `POST /maintenance/prune`; `PRUNE_INTERVAL_MINUTES` makes the server prune on its own that often (unset: never), and `PRUNE_MARGIN_HOURS` (default 24) is how long rows are kept past the point they are unneeded. After editing `modules/persistence/src/schema.ts`, run `pnpm build && pnpm --filter @4x-engine/persistence db:generate <snake_case_name>` to add a migration. Files are named `<UTC yyyyMMddHHmmss>_<name>.sql`.

### API

| Method   | Path                                                | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST`   | `/accounts`                                         | `{ name }` returns `{ accountId, token }`. Dev auth only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST`   | `/colonies`                                         | Founds the caller's one colony with the pack's starting resources, on a tile chosen as described above. 409 `COLONY_LIMIT_REACHED`, `MAP_FULL` or `CONFLICT`.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GET`    | `/colonies/:id`                                     | State settled to now: `position` (`{ x, y }`, the top-left tile) and `size`, `role`, resources (`perHour` is net of consumption), caps, buildings, `buildQueue`, `units`, `trainingQueue`, `research`, `researchQueue`, `items`, `perks` (active only), `queueLimits`, `wounded` (`{ unitId: count }`), `hospitalCapacity`, `healQueue` (at most one `{ unitId, count, startedAt, endsAt }`), `incoming` (attacks on the way, `{ marchId, attackerColonyId, arrivesAt }`, soonest first), `marches`, `formations` (one per march slot), `marchLimit` and `marchSize` (null when there is no cap; see below). |
| `POST`   | `/colonies/:id/builds`                              | `{ buildingId }` starts the next level. Returns 409 `QUEUE_BUSY`, `ALREADY_QUEUED`, `PREREQUISITE_NOT_MET`, `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS` when it can't.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST`   | `/colonies/:id/research`                            | `{ researchId }` starts the next level. 400 `UNKNOWN_RESEARCH`; 409 `RESEARCH_BUSY`, `ALREADY_QUEUED`, `MAX_LEVEL_REACHED`, `PREREQUISITE_NOT_MET`, `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS`.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST`   | `/colonies/:id/marches`                             | `{ spawnId, army: { unitId: count } }` sends a march; `{ nodeId, army }` gathers at a node (see Gathering); `{ colonyId, army }` attacks a colony (see Attacking colonies). 400 `UNKNOWN_SPAWN`, `UNKNOWN_NODE`, `UNKNOWN_COLONY`, `UNKNOWN_UNIT`, `INVALID_COUNT`, `UNIT_CANNOT_FIGHT`; 409 `TARGET_SHIELDED`, `ALLIED_TARGET`, `MARCH_LIMIT_REACHED`, `MARCH_SIZE_EXCEEDED` or `INSUFFICIENT_UNITS`.                                                                                                                                                                                                       |
| `POST`   | `/colonies/:id/marches/:marchId/recall`             | Walks an outbound or gathering march home (see Recall and Gathering) and returns the colony. 404 `NOT_FOUND`; 409 `MARCH_NOT_RECALLABLE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PUT`    | `/colonies/:id/formations/:slot`                    | `{ army, defends }` saves a march slot's line-up and whether it defends (see Formations and the garrison). 400 `UNKNOWN_FORMATION`, `UNKNOWN_UNIT`, `INVALID_COUNT`, `UNIT_CANNOT_FIGHT`.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST`   | `/colonies/:id/role`                                | `{ roleId }` picks the colony's role (see Roles) and returns the colony. 400 `UNKNOWN_ROLE`; 409 `ROLE_ALREADY_CHOSEN`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST`   | `/colonies/:id/items/:itemId/use`                   | `{ count?, target? }` uses `count` (1–10000, default 1) of an item (see Items) and returns the colony; a speed-up's `target` is `{ queue, index }`. 400 `UNKNOWN_ITEM`, `INVALID_COUNT`, `INVALID_TARGET`; 409 `INSUFFICIENT_ITEMS`.                                                                                                                                                                                                                                                                                                                                                                         |
| `GET`    | `/colonies/:id/alliance`                            | `{ alliance, request }`: the colony's alliance (see Alliances), or null, and its pending request to join one (`{ colonyId, allianceId, requestedAt }`), or null. An alliance is `{ id, name, description, leaderColonyId, members: [{ colonyId, joinedAt, rankId, titleId }], createdAt }`, members in join order; `rankId` is null for the leader and when the pack has no ranks.                                                                                                                                                                                                                           |
| `POST`   | `/colonies/:id/alliance`                            | `{ name }` creates an alliance led by the colony and returns it. 409 `ALREADY_IN_ALLIANCE` or `ALLIANCE_COOLDOWN`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POST`   | `/colonies/:id/alliance/request`                    | `{ allianceId }` asks to join it, replacing any earlier request; returns `{ colonyId, allianceId, requestedAt }`. 404 `UNKNOWN_ALLIANCE`; 409 `ALREADY_IN_ALLIANCE` or `ALLIANCE_COOLDOWN`.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `DELETE` | `/colonies/:id/alliance/request`                    | Cancels the colony's request; returns `{ alliance, request: null }`. 404 `UNKNOWN_REQUEST`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GET`    | `/colonies/:id/alliance/requests`                   | `{ requests }`: requests to join the colony's alliance, oldest first. 409 `NOT_IN_ALLIANCE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST`   | `/colonies/:id/alliance/approve`                    | `{ colonyId }`: the leader, or a rank with `approveRequests`, admits that colony and gets the alliance back. 404 `UNKNOWN_REQUEST`; 409 `NOT_PERMITTED`, `NOT_IN_ALLIANCE`, `ALLIANCE_FULL` or `RANK_FULL`.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST`   | `/colonies/:id/alliance/reject`                     | `{ colonyId }`: the leader, or a rank with `approveRequests`, turns the request down and gets `{ requests }` back. 404 `UNKNOWN_REQUEST`; 409 `NOT_PERMITTED` or `NOT_IN_ALLIANCE`.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `POST`   | `/colonies/:id/alliance/leave`                      | Leaves the colony's alliance; returns `{ alliance: null, request: null }`. 409 `NOT_IN_ALLIANCE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST`   | `/colonies/:id/alliance/kick`                       | `{ colonyId }`: the leader, or a rank with `kick`, removes a member of a lower rank and gets the alliance back. 400 `UNKNOWN_MEMBER`; 409 `NOT_PERMITTED` or `NOT_IN_ALLIANCE`.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST`   | `/colonies/:id/alliance/rank`                       | `{ colonyId, rankId }`: the leader moves that member to a rank and gets the alliance back. 400 `UNKNOWN_MEMBER` or `UNKNOWN_RANK`; 409 `NOT_PERMITTED`, `NOT_IN_ALLIANCE` or `RANK_FULL`.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST`   | `/colonies/:id/alliance/title`                      | `{ colonyId, titleId }`: the leader gives that member a title, or takes it away with `titleId: null`, and gets the alliance back. 400 `UNKNOWN_MEMBER` or `UNKNOWN_TITLE`; 409 `NOT_PERMITTED`, `NOT_IN_ALLIANCE`, `RANK_TOO_LOW` or `TITLE_FULL`.                                                                                                                                                                                                                                                                                                                                                           |
| `POST`   | `/colonies/:id/alliance/leader`                     | `{ colonyId }`: the leader hands the lead to that member and gets the alliance back. 400 `UNKNOWN_MEMBER`; 409 `NOT_PERMITTED` or `NOT_IN_ALLIANCE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `PUT`    | `/colonies/:id/alliance/description`                | `{ description }`: the leader sets the alliance's description and gets the alliance back. 400 `DESCRIPTION_TOO_LONG`; 409 `NOT_PERMITTED` or `NOT_IN_ALLIANCE`.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST`   | `/colonies/:id/alliance/disband`                    | The leader disbands the alliance at once; returns `{ alliance: null, request: null }`. 409 `NOT_PERMITTED` or `NOT_IN_ALLIANCE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET`    | `/colonies/:id/alliance/rewards`                    | `{ rewards, next }`: up to 50 claimable payouts, soonest to expire first. Each is `{ stintId, interval, kind, roleId, earnedAt, expiresAt, resources, items }`. Pass `next` as `?after=...` for more (`null` at the end).                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST`   | `/colonies/:id/alliance/rewards/claim`              | `{ stintId, interval }` claims one payout; `{ all: true }` claims all available payouts. Returns the credited `{ resources, items }`. 404 `UNKNOWN_ALLIANCE_REWARD` for a specified payout that isn't claimable.                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET`    | `/colonies/:id/alliance/announcements`              | `{ announcements, next }`: up to 20 posts, newest first. Each is `{ id, allianceId, authorColonyId, text, postedAt }`. Pass `next` as `?after=...` for older posts (`null` at the end). 409 `NOT_IN_ALLIANCE`.                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST`   | `/colonies/:id/alliance/announcements`              | `{ text }` posts an announcement and returns it (201). 400 `INVALID_ANNOUNCEMENT_TEXT` for blank text or NUL, or `ANNOUNCEMENT_TOO_LONG`; 409 `NOT_IN_ALLIANCE` or `NOT_PERMITTED`; 429 `ANNOUNCEMENT_RATE_LIMITED`.                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET`    | `/colonies/:id/alliance/build-help`                 | `{ requests, maxHelpers }` for the caller's current alliance, soonest to finish first. Each request is `{ id, colonyId, buildingId, targetLevel, endsAt, helpCount, helpedByYou }`.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `POST`   | `/colonies/:id/alliance/build-help`                 | `{ buildingId, targetLevel }` asks for help on that running upgrade and returns the request (201). 404 `UNKNOWN_ACTIVE_UPGRADE`; 409 `BUILD_HELP_ALREADY_REQUESTED`.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST`   | `/colonies/:id/alliance/build-help/:requestId/help` | Helps the upgrade (204). 404 `UNKNOWN_BUILD_HELP_REQUEST` for an expired, invalidated, or out-of-alliance request; 409 `BUILD_HELP_SELF`, `BUILD_HELP_ALREADY_GIVEN`, or `BUILD_HELP_LIMIT_REACHED`.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET`    | `/alliances/:allianceId`                            | Any alliance, as above. 404 `UNKNOWN_ALLIANCE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET`    | `/map`                                              | `{ asOf, width, height, colonySize, colonies, spawns, nodes }`; each colony is `{ id, x, y }`, its anchor tile; each spawn is `{ id, encounterId, level, x, y, up, respawnsAt }` (`respawnsAt` is null while it is up); each node is `{ id, resource, x, y, left, occupiedBy, respawnsAt }` (`left` excludes what the march holding it has gathered so far; `occupiedBy` is that march's colony).                                                                                                                                                                                                            |
| `POST`   | `/colonies/:id/training`                            | `{ unitId, count }` (count 1–10000) starts training. 400 `UNKNOWN_UNIT`; 409 `TRAINING_BUSY`, `TRAINING_BUILDING_NOT_BUILT`, `TRAINING_CAPACITY_EXCEEDED`, `PREREQUISITE_NOT_MET`, `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS`.                                                                                                                                                                                                                                                                                                                                                                         |
| `POST`   | `/colonies/:id/heal`                                | `{ unitId, count }` (count 1–10000) heals wounded units (see Wounded and hospitals). 400 `UNKNOWN_UNIT`; 409 `HEAL_BUSY`, `INSUFFICIENT_WOUNDED` or `INSUFFICIENT_RESOURCES`.                                                                                                                                                                                                                                                                                                                                                                                                                                |

`buildQueue`, `trainingQueue` and `researchQueue` are lists of running jobs, oldest first: `{ buildingId, targetLevel, startedAt, endsAt }`, `{ unitId, count, startedAt, endsAt }` and `{ researchId, targetLevel, startedAt, endsAt }`. An empty queue is `[]`. Before queue grants, `buildQueue` and `trainingQueue` were one job or `null`; clients must read them as lists now. `research` is `{ researchId: level }` for finished levels, and `queueLimits` is `{ build, training, research }`, the jobs each queue may run at once (`training` is per training building).

`marches` is a list, oldest first, of `{ id, spawnId, encounterId, level, targetColonyId, nodeId, target: { x, y }, army, phase, startedAt, arrivesAt, returnsAt, result }`; `phase` is `outbound`, `gathering`, `returning` or `done`; `result` is null until arrival (until it leaves, for a node march), then `{ outcome: "fought", winner, rounds, attackerLosses, defenderLosses }` (plus `loot` against a colony), `{ outcome: "gathered", gathered, losses }`, `{ outcome: "no-target" }`, `{ outcome: "occupied" }` or `{ outcome: "recalled" }`.

Send `Authorization: Bearer <token>` on every colony route and on `/map`.

All build-help routes return 404 `ALLIANCE_BUILD_HELP_DISABLED` for a pack that has not opted in, or 409 `NOT_IN_ALLIANCE` for a caller without a current alliance.

`POST /maintenance/prune` prunes arrival rows and alliance history (see Pruning arrival rows and Alliances) and returns how many it deleted from each table. It exists only when `MAINTENANCE_TOKEN` is set, and takes `Authorization: Bearer <MAINTENANCE_TOKEN>` (401 otherwise).

## Using it from a game

A game repo depends on a released version of the engine and points it at its own pack:

```bash
CONTENT_PACK=./content/my-game pnpm --filter @4x-engine/bootstrap start
```

Engine fixes reach every game when the game upgrades its engine version, so nothing is copied between games.
