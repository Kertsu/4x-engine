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
// map.json; the file is optional (default: 100 × 100, 10 s per tile, 2 × 2 bases, no spawns)
{
    "width": 20,
    "height": 20,
    "secondsPerTile": 10,
    "baseSize": 2,
    "maxViewportArea": 1600,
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

## Base placement

Every [world](worlds.md#maps) has a map of its own, all of them laid out by the same `map.json`, and a base stands on one of them, its home world's (`mapWorldId`, the same as `homeWorldId` until bases can visit another world). Each base's map marker includes its current [public profile](profiles.md) and its `homeWorldId`, without changing the marker's anchor.

A base covers `baseSize` × `baseSize` tiles (default 2 × 2); a spawn covers one tile. The map is cut into blocks of that size, aligned to multiples of `baseSize`, and each base fills one block, so bases never partly overlap. If `width` or `height` isn't a multiple of `baseSize`, the leftover strip at the right or bottom edge holds no base (spawns may still go there). A base gets its block on its world's map when it is founded, and the bases of other worlds don't count: two bases of two worlds can have the same `position`. A new base goes to the edge band (the outer 2 rings of blocks) while the band has a free block, and inside it once the band is full. Within each, the base's id picks the order in which it tries the blocks: a hash (FNV-1a) of the id picks a start block, and another hash a step, and the base tries the start block, then the block one step further, then two steps, and so on, counting the blocks row by row and wrapping around, until it has tried every block. So bases founded together spread over the band, and later over the inside, instead of queueing for one block, and the last free block is found wherever it is. The id is a random one the server makes for each founding, so a player can't choose or foresee their block, and sending the same request again returns the base the first one founded. Blocks that hold a spawn, a node or another base of that map are never used. The same id and occupied blocks give the same placement, and no random state is stored. A base's `position` is its block's top-left tile. A full map refuses new bases (`MAP_FULL`, 409), while the other worlds' maps still take them.

A founding asks the database about a few blocks of its order at a time, so it reads the taken blocks it passes, not every base of the map: once the band is full, each taken block of the band once, and then a few inside. It claims the block it takes until it commits, and passes over the blocks that other foundings in progress have claimed, so foundings at the same moment take different blocks, on one server or many. A founding can go inside while the remaining edge blocks are claimed, even if one of those claims later rolls back. One whose only free blocks are claimed by foundings in progress waits for one of them, and takes that block if that founding fails. If another base takes the chosen block of that map first all the same, founding tries again in a new transaction with the same base ID. It returns `CONFLICT` (409) after ten lost blocks. Lost blocks do not advance the [profile name](profiles.md) suffix, and name clashes do not use up block attempts.

## Viewing the map

`GET /map` shows one world's map: all of it, or only a rectangle of it. A rectangle is `x`, `y`, `width` and `height`, all four or none: it holds every tile with `x ≤ tile.x < x + width` and `y ≤ tile.y < y + height`, so tiles count from 0 like the map's and its right and bottom edges are outside. `x` and `y` are whole numbers from 0, `width` and `height` whole numbers from 1, each written once as plain digits (no sign, decimal point or exponent) and no larger than 2^53 − 1; anything else, or only some of the four, is `INVALID_VIEWPORT` (400). The rectangle is clamped to the map: a part past the right or bottom edge is dropped, and one that lies wholly past it is empty and shows nothing, without an error.

Bases come in order of their anchor's `x`, then `y`. A base is shown when any tile of its `baseSize` × `baseSize` footprint is in the rectangle, so also one whose anchor is left of or above it; a spawn or node when its tile is. What is shown is exactly what the whole map shows for that rectangle at the same moment: a spawn's state is what the last fight there [left of it](#at-the-spawn), and a node's what [last happened there](gathering.md#on-time), so only those in the rectangle are read. A node's `left` doesn't count what its holder has gathered so far. The map waits for nobody: a spawn or a node where something is due but not processed yet shows as before it, a second or so longer. The response keeps the map's `width`, `height` and `baseSize`.

`maxViewportArea` (optional, no cap when absent) is the most tiles one request may show, counted after clamping; more is `VIEWPORT_TOO_LARGE` (400). A request without a rectangle counts the whole map, so a cap smaller than `width` × `height` refuses it: clients of such a pack ask for rectangles. `GET /map/info?worldId=` gives a signed-in player what they need to plan them: `{ worldId, width, height, baseSize, secondsPerTile }`, and `maxViewportArea` when the pack sets it. These are the same for every world, but it takes a `worldId` like `/map` and refuses an unknown one the same way (`UNKNOWN_WORLD`, 404), so worlds may have maps of their own later without a new route.

A map with room for more than 500 bases (`width` × `height` / `baseSize`²), whole or a rectangle, is a [heavy read](power.md#what-a-page-costs) and may wait for its turn before it gets `503 SERVER_BUSY`: 500 bases take about 10 ms, 10,000 about 0.2 seconds, and 100,000 1.5 seconds or more. A smaller one waits for nobody, so a pack with a big map should set `maxViewportArea`.

## Marches

A march targets a spawn: the one on its base's [world's map](worlds.md#maps). Sending one takes the units out of the base at once; at most `marches` (see `grants`) can be out together (`MARCH_LIMIT_REACHED`), and one march carries at most `marchSize` units in total, if a cap is set (`MARCH_SIZE_EXCEEDED`). One-way travel time is the straight-line distance from the base's centre to the spawn × `secondsPerTile`, rounded up to whole seconds (at least 1). `arrivesAt` is `startedAt` plus one leg, and `returnsAt` is one more leg after that. Encounters have no `travelSeconds`: distance is the only source of travel time. At `returnsAt` survivors rejoin the base and, on a win, the spawn's level reward is added up to applicable [storage caps](README.md#resources) and its `items` go to the inventory (a draw, a loss or no target gives nothing). Losses die, except those wounded (see [Wounded and hospitals](wounded-and-hospitals.md)). The phase is `outbound`, `returning` or `done`, computed on read. The last 5 returned marches stay on the base; the report inbox below keeps a longer history.

## Formations and the garrison

A base has one formation per march slot, so `marches` (see `grants`) sets how many. A formation is a saved line-up, `{ army, defends }`, set with `PUT /bases/:id/formations/:slot` (slots are 0-based; a slot at or past `marches` is `UNKNOWN_FORMATION`, 400). Its army is checked like a march's but may be empty, and may name more units than the base has. Units have no fixed slot: they stay in the base's `units` pool, and a formation only says how many of each would go. The **garrison**, the army that defends the base when another base attacks it, is worked out when the attack lands: ticked slots (`defends: true`) in slot order, each taking up to its line-up from the units at home that an earlier slot hasn't taken. Units on a march are not at home, and units in no ticked slot don't fight. With no ticked slot, the base has no garrison. Formations that a lost `marches` grant puts out of range are kept but ignored.

## Depletion and respawn

A march that wins on arrival depletes its spawn until `arrivesAt + respawnSeconds`. A march that arrives while the spawn is gone doesn't fight: its result is `{ "outcome": "no-target" }` and every unit comes home. This result is generic, so any target that can vanish before a march arrives can reuse it. A loss or draw leaves the spawn up. How that is worked out and kept is [below](#at-the-spawn).

## Report inbox

Each base has an inbox of reports `{ id, type, at, payload, read }`. `type` is a generic string and `payload` is JSON shaped by it. When a march's return is settled, a `march.fought`, `march.gathered`, `march.no-target`, `march.occupied` or `march.recalled` report is filed with payload `{ marchId, spawnId, encounterId, level, targetBaseId, nodeId, result, reward }` (the fields of the other kinds of target are null), where `reward` is what was actually added after storage caps (`{}` without a win), with any items won under `reward.items` (so no resource may be called `items`). The report's id is the march id and its `at` is the march's `returnsAt`, not the time it was read, so settling the same return twice always gives the same report. The inbox shows the newest 50 reports (`KEPT_REPORTS`) by `at`, then `id`; filing a 51st hides the oldest, read or not. A report is never changed after it is filed, except that it is marked read: filing its id again changes nothing. Three reports are the exception, because others can cause them again and again: that of an [invite to an alliance](alliances.md#invites), that of a [base that joined one](alliances.md#joining) and that of an [alliance's new tag](alliances.md#tags). The alliance's next invite or tag, or that base's next join, takes the old report out of the inbox and files its own, with a new id. An inbox that shows 10 of one of these types (`KEPT_REPEATED_REPORTS`) and none for that alliance or base gives up the oldest of the type instead, whoever caused it. So these reports leave room for the others, whether one player causes them or many. An old one that is hidden already stays for [maintenance](pruning.md#reports).

Settling stays lazy, and `GET /bases/:id` stays read-only. A report a read would file isn't lost: every write path (builds, training, marches, recall) saves its settled base, and the reports endpoints settle and save under the base's row lock when a march has come home since the last save. Whichever settle saves first files the report, with the same id and `at` it would have had anywhere else.

Scout, attack, rally and reinforcement reports also store [profile snapshots](profiles.md#public-display). Ordinary encounter and gathering returns do not include them. A march to a spawn or a [node](gathering.md#when-an-arrival-fails) whose landing [couldn't be processed](#when-a-landing-fails) also files a `march.returned` report.

## Recall

This is the ordinary march rule. [Rallies](rallies.md#gathering-and-launch) use the recall times of the leader and joins.

`recallMarch(pack, base, marchId, now, mode)` brings a march home early. In `walk` mode an outbound march turns around at once and takes as long to come back as it has travelled: `returnsAt = now + (now - startedAt)`. It never arrives: `arrivesAt` becomes the turn-around time, its result is `{ "outcome": "recalled" }`, and every unit comes home with no reward. In `instant` mode the march is home now (`returnsAt = now`), whether outbound (it becomes `recalled` too) or already returning (it keeps its result and reward). Only `walk` is exposed by the API; `instant` is the hook for a future teleport. Recalling a march that is already home, or a march in `walk` mode once it has arrived, fails with `MARCH_NOT_RECALLABLE` (409); an unknown march is `NOT_FOUND`. A recall takes the march's arrival off the [list](../arrivals.md#the-scheduled-list) in the same transaction, or finds it done: it comes wholly before the landing or after it, also by the clock of a server that is a few seconds behind. A march that [gathers at a node](gathering.md#recall) leaves it at once with what it has.

## At the spawn

Reaching a spawn is an [arrival](../arrivals.md) on the list, at `arrivesAt`, for a march (`spawn-march`) and for a rally (`spawn-rally-landing`, which [the launch](rallies.md#the-launch) adds). It lists whoever comes and the spawn's point on its [world's map](worlds.md#maps), so what reaches one spawn is processed one after the other, by time and then by march id, a rally by its leader's. Each is processed once: its bases are settled to that moment, they fight if the spawn is up, and one transaction saves every result and [fact](events.md#facts) with what is left of the spawn. The way home and the reward come later, at `returnsAt`, when the base is settled.

**What is kept of a spawn** is one row of `map_points` for each world and spawn, once somebody has fought there: when it is back (`back_at`), and when that fight was (`as_of`). Without a row, or once `back_at` has passed, it is up; nothing ticks. A spawn id names the same spawn in every world, but each world's has a state of its own.

**The army and its [modifiers](combat.md)** are those of the march as it was sent, so later changes never affect the fight. Who comes home, and what is wounded, is worked out from the saved result.

**A new version of the pack** counts from the next landing on: the spawn's army, level and `respawnSeconds` are those of the pack that the server has which processes it, and a spawn that isn't in it gives `no-target`. What has happened stays: a saved result, and the moment an emptied spawn is back, don't change with the pack. (Until hunts were on the list, a fight that a base hadn't saved yet was worked out again by the pack of each read.) Only the reward is that of the pack at `returnsAt`.

**Clocks.** A march or a rally to a spawn starts at the server's time, or at the last fight there if a server whose clock is ahead has dated that later. So nothing reaches a spawn before a fight that is saved, and everybody's report tells the same story.

**Many at one spawn** wait for each other as they land, about 40 ms for each march and 18 ms for each base in a rally, and so does whoever sends a march there meanwhile. So ten marches and a rally of ten take 0.6 s, and a rally of 100 takes 1.8 s. Nobody else waits, unless those who do take all connections of a server. Players who send to one spawn at the same time don't wait for each other: 300 at once on one server are done in 2 s.

### When a landing fails

A landing that keeps failing, or that an operator cancels, [ends safely](../arrivals.md#failures): the march turns around at `arrivesAt` with every unit and without a reward, and is home at `returnsAt`, with the result `{ "outcome": "recalled" }` and a `march.returned` report dated `arrivesAt` with `{ marchId, spawnId }`, besides the usual `march.recalled` once home. The spawn stays as it is. For a rally see [there](rallies.md#when-a-landing-fails). Until then, requests of the base get `503 ARRIVAL_PENDING`, as do those of whoever reaches the same spawn after it.

### Deploying and going back

Servers from before hunts were on the list can run beside newer ones, and one rolling deploy is enough. Nothing has to be stopped before: the migration puts every march and rally on the list that is under way to a spawn, or was there without being saved for its base. It can't tell when an empty spawn is back, as that would take a replay of its fights. So every spawn is up after it, and what was under way finds its spawn up and leaves it up: nobody goes without a fight because of another. That includes a march that had reached an empty spawn, as long as nothing had saved that: its player may have seen it come home with nothing, and now it has fought, and may have lost. What had landed without being saved is processed first, about 50 a second on each server, and what falls due meanwhile is late by as much, unless somebody asks for it. While both versions run, the older servers:

- can't send a march to a spawn or start a rally on one (the player gets a 500 and keeps the troops). They can call back any;
- show every spawn as up on their map;
- answer `503 ARRIVAL_PENDING` for a base whose march or rally is due at a spawn until a newer server has processed it. So let no long time pass with only older servers after the migration.

To go back to such a version, stop every newer server, then run this in one transaction (`psql -1 -v ON_ERROR_STOP=1 -f`). It gives the older servers what is under way, and every spawn is up again:

```sql
select pg_advisory_xact_lock(4000000001);
alter table spawn_arrivals drop constraint spawn_arrivals_deployment;
alter table spawn_arrivals add constraint spawn_arrivals_deployment
    check ((rally_id is null) = (army is not null));
insert into spawn_arrivals (world_id, spawn_id, march_id, arrives_at, army, modifiers)
select world_id, spawn_id, id, arrives_at, army, modifiers from marches
where spawn_id is not null and rally_id is null and result is null;
insert into spawn_arrivals (world_id, spawn_id, march_id, arrives_at, rally_id)
select world_id, target->>'spawnId', id, arrives_at, id from rallies
where id in (
    select detail_id from arrivals where kind in ('spawn-rally-launch', 'spawn-rally-landing')
);
delete from arrivals where kind in ('spawn-march', 'spawn-rally-landing');
update arrivals set kind = 'rally-launch' where kind = 'spawn-rally-launch';
drop table map_points;
```

A newer version than that keeps the state of [nodes](gathering.md#deploying-and-going-back) too: go back from there first. The migration doesn't run a second time by itself: before a newer server starts again, run its file (`…_hunts_on_time.sql`) by hand in the same way.
