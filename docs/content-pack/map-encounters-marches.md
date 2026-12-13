# Map, encounters and marches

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
            "level": 1,
            "amount": 300,
            "ratePerHour": 3600,
            "x": 6,
            "y": 10,
            "respawnSeconds": 600,
        },
    ],
}
```

An encounter is a hostile army to fight (PvE); each game names and themes its own. `levels[i]` is level i + 1, so the pack sets the max level (15 in one game, 30 in another). Each level's `army` units must exist and have `stats`; `reward` resources and `items` must exist. A level with `rallyOnly: true` refuses an ordinary march (`RALLY_REQUIRED`). See [Rallies](rallies.md) for starting and joining one, and for `rallyReward`.

The map is a grid of integer tiles, `0 ≤ x < width`, `0 ≤ y < height`. There is no terrain, pathfinding or fog. A **spawn** places one encounter at one level on one tile; its `encounterId` and `level` must exist, its tile must be on the map, and no two spawns share a tile. The spawn list is fixed by the pack. A **node** places `amount` of one `resource` on one tile for marches to gather (see [Gathering](gathering.md)); its resource must exist, its tile must be on the map, and it can't share a tile with a spawn or another node. Nodes are fixed by the pack too.

## Colony placement

Each colony's map marker includes its current [public profile](profiles.md), without changing the marker's anchor.

A colony covers `colonySize` × `colonySize` tiles (default 2 × 2); a spawn covers one tile. The map is cut into blocks of that size, aligned to multiples of `colonySize`, and each colony fills one block, so colonies never partly overlap. If `width` or `height` isn't a multiple of `colonySize`, the leftover strip at the right or bottom edge holds no colony (spawns may still go there). A colony gets its block when it is founded. A hash (FNV-1a) of the colony's id picks a start block in the edge band (the outer 2 rings of blocks, in row-major order); if that block is taken, the colony gets the next free block along the band, and once the band is full, the first free inner block in row-major order. Blocks that hold a spawn, a node or another colony are never used. The same id always gets the same block, and no random state is stored. A colony's `position` is its block's top-left tile. A full map refuses new colonies (`MAP_FULL`, 409). If two colonies are founded at the same moment and want the same block, a unique constraint makes one of them fail with `CONFLICT`, and that request can be retried.

## Marches

A march targets a spawn. Sending one takes the units out of the colony at once; at most `marches` (see `grants`) can be out together (`MARCH_LIMIT_REACHED`), and one march carries at most `marchSize` units in total, if a cap is set (`MARCH_SIZE_EXCEEDED`). One-way travel time is the straight-line distance from the colony's centre to the spawn × `secondsPerTile`, rounded up to whole seconds (at least 1). `arrivesAt` is `startedAt` plus one leg, and `returnsAt` is one more leg after that. Encounters have no `travelSeconds`: distance is the only source of travel time. At `returnsAt` survivors rejoin the colony and, on a win, the spawn's level reward is added up to applicable [storage caps](README.md#resources) and its `items` go to the inventory (a draw, a loss or no target gives nothing). Losses die, except those wounded (see [Wounded and hospitals](wounded-and-hospitals.md)). The phase is `outbound`, `returning` or `done`, computed on read. The last 5 returned marches stay on the colony; the report inbox below keeps a longer history.

## Formations and the garrison

A colony has one formation per march slot, so `marches` (see `grants`) sets how many. A formation is a saved line-up, `{ army, defends }`, set with `PUT /colonies/:id/formations/:slot` (slots are 0-based; a slot at or past `marches` is `UNKNOWN_FORMATION`, 400). Its army is checked like a march's but may be empty, and may name more units than the colony has. Units have no fixed slot: they stay in the colony's `units` pool, and a formation only says how many of each would go. The **garrison**, the army that defends the colony when another colony attacks it, is worked out when the attack lands: ticked slots (`defends: true`) in slot order, each taking up to its line-up from the units at home that an earlier slot hasn't taken. Units on a march are not at home, and units in no ticked slot don't fight. With no ticked slot, the colony has no garrison. Formations that a lost `marches` grant puts out of range are kept but ignored.

## Depletion and respawn

A march that wins on arrival depletes its spawn until `arrivesAt + respawnSeconds`. A march that arrives while the spawn is gone doesn't fight: its result is `{ "outcome": "no-target" }` and every unit comes home. This result is generic, so any target that can vanish before a march arrives can reuse it. A loss or draw leaves the spawn up.

## Report inbox

Each colony has an inbox of reports `{ id, type, at, payload, read }`. `type` is a generic string and `payload` is JSON shaped by it. When a march's return is settled, a `march.fought`, `march.gathered`, `march.no-target`, `march.occupied` or `march.recalled` report is filed with payload `{ marchId, spawnId, encounterId, level, targetColonyId, nodeId, result, reward }` (the fields of the other kinds of target are null), where `reward` is what was actually added after storage caps (`{}` without a win), with any items won under `reward.items` (so no resource may be called `items`). The report's id is the march id and its `at` is the march's `returnsAt`, not the time it was read, so settling the same return twice always gives the same report. The inbox keeps the newest 50 reports (`KEPT_REPORTS`); filing a 51st drops the oldest, read or not.

Settling stays lazy, and `GET /colonies/:id` stays read-only. A report a read would file isn't lost: every write path (builds, training, marches, recall) saves its settled colony, and the reports endpoints settle and save under the colony's row lock when a march has come home since the last save. Whichever settle saves first files the report, with the same id and `at` it would have had anywhere else.

Scout, attack, rally and reinforcement reports also store [profile snapshots](profiles.md#public-display). Ordinary encounter and gathering returns do not include them.

## Recall

This is the ordinary march rule. [Rallies](rallies.md#gathering-and-launch) retain the shared arrival row on recall and use the recall times of the leader and joins.

`recallMarch(pack, colony, marchId, now, mode)` brings a march home early. In `walk` mode an outbound march turns around at once and takes as long to come back as it has travelled: `returnsAt = now + (now - startedAt)`. It never arrives: `arrivesAt` becomes the turn-around time, its result is `{ "outcome": "recalled" }`, and every unit comes home with no reward. In `instant` mode the march is home now (`returnsAt = now`), whether outbound (it becomes `recalled` too) or already returning (it keeps its result and reward). Only `walk` is exposed by the API; `instant` is the hook for a future teleport. Recalling a march that is already home, or a march in `walk` mode once it has arrived, fails with `MARCH_NOT_RECALLABLE` (409); an unknown march is `NOT_FOUND`. A recall deletes the march's arrival row in the same transaction. Arrival rows are otherwise append-only, but this one is safe to remove: the march hadn't arrived, so its arrival is still in the future, no reader can have seen an outcome that depends on it, and later replays simply never see it.

## Shared spawns, lazily

Spawn state is never stored and nothing ticks. When a march is sent, the server writes an arrival row `(spawnId, marchId, arrivesAt, army, modifiers)`, and that row never changes. `modifiers` are the attacker's [combat modifiers](combat.md) when the march was sent, so later changes never affect the fight, and no reader needs another colony's state to replay it. A spawn's state at any moment comes from replaying its arrivals up to that moment, ordered by `arrivesAt` then march id: an arrival while the spawn is up fights its full army, and a win depletes it. Combat is pure and every arrival is recorded before it happens, so every reader replays the same list and gets the same results, whichever colony is read first. If colony B's player opens the app before colony A's, but A's march arrived first, A still wins and B still finds nothing. A newly sent march always arrives in the future, so it can only change outcomes that haven't happened yet. No locks are needed. Rows no replay can need again are pruned (see [Pruning arrival rows](pruning.md)).

A rally writes one arrival at start in the same timeline, keyed by the leader's march id. It reads the roster at launch instead of carrying one army in the arrival row. A cancelled rally does not fight; its participants' reports include `rallyId`.
