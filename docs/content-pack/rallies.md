# Rallies

A rally shares one fight at a spawn or another base. The leader must be in an alliance and chooses one of the positive waits in `base.json` (for example, `"rallyWaitSeconds": [30, 60, 120]`). Omit the list to disable starting rallies. No joiners are required. An encounter level can set `"rallyOnly": true` to reject ordinary marches with `RALLY_REQUIRED`.

The leader and each joiner use one of their own march slots and obey their own `marchSize`. `rallySize` is a separate grant: the leader's total at start caps the whole rally, including their own units. An unset grant means no cap. Only one join per base per rally, even after recall, and a leader cannot join their own rally. Recalled troops no longer occupy rally capacity, but their own march slot stays busy until they return.

## Gathering and launch

A rally walks on its leader's [world's map](worlds.md#maps), and every participant must stand on that map: a base target on another one is `DIFFERENT_MAP` (409) at start, as for an attack, and so is a joiner on another map, checked after `OWN_RALLY` and `NOT_ALLIED`. Joining requires current membership in the rally's alliance. Joiners walk to the leader's base and must reach it by `launchAt`. At `launchAt`, the rally travels from the leader's centre to the target at the usual map speed (to the centre for a base). The attack on a base is written at start, together with [the launch](#the-launch). While gathering, the roster shows all non-recalled joins, including those still travelling.

Before launch, a joiner can recall their troops, and the leader can cancel the whole rally. A joiner walks back the way they came, or from the leader if already there. The leader's troops are still home. After launch and before arrival, only the leader can recall the whole rally. The leader reverses the travelled leg; joiners walk straight home from the rally's position at recall. A recalled or cancelled rally never fights.

### The launch

The launch is an [arrival](../arrivals.md) at `launchAt`, on the list from the start of the rally. It lists the leader, every joiner and the target, a base or the spawn's point on its map. A join adds the joiner, a joiner's recall takes it off, and the leader's cancel removes the launch, each in the transaction of that request.

When it is processed, it checks who is in the rally's alliance at `launchAt`, however late that is: a leader who has left cancels the rally, and a joiner who has left turns back. It saves the roster once, and from then on nothing changes who is in the rally: not a leave, a kick or a disband, nor a join. The landing reads that roster and nothing else. Leaving at the very moment of the launch is too late, and so is joining the alliance then.

The launch puts the landing on the list, in the same transaction, for those who set out and the target: it is [processed once, when it happens](#fight-and-return). A leader's recall takes it off again. Whoever reaches the same spawn later comes after the launch and the landing, however late those are processed.

### When a launch fails

A launch that keeps failing, or that an operator cancels, [ends safely](../arrivals.md#failures): nobody sets out. Everyone in the rally walks home from the leader at `launchAt` with all they brought, and gets a `rally.returned` report dated `launchAt` with `{ rallyId, leaderBaseId, targetBaseId, spawnId }`, besides the usual `march.recalled` once home. The target gets no report, and the rally leaves its view; a spawn stays as it is. Until then, requests of every base in the rally and of its target get `503 ARRIVAL_PENDING`.

### Locks and clocks

Rally writes lock the alliance first, then the affected bases in id order: the leader, the joiners who haven't turned back, and the defender for a base rally. A membership change locks nobody in a rally but the changing base, as the launch and the landing take that lock too, and judge once who is in which alliance. Writes take effect at the clock time after locking. Concurrent joins cannot both claim the last space.

With several servers, a rally or a join may start a little later than another server's clock says it is. It counts there from the moment it is saved, as it stands at its start: in the list and in the defender's view, for the capacity and for a recall. Troops recalled before their start are home at once. A recall counts from the moment it is saved too, whatever the other clocks say: the roster is without those troops, and their space is free.

A server whose clock is ahead also launches a rally a little early. From then on it has launched for everybody: a join is `RALLY_NOT_GATHERING`, a joiner's recall `MARCH_NOT_RECALLABLE`, the leader's recall counts from `launchAt`, and a base that leaves or joins the rally's alliance does so after the launch. A base that such a server has saved past `launchAt` can't join a rally that still gathers either (`RALLY_NOT_GATHERING`): it would come to the launch too late.

Such a server also saves a landing a little early. From then on the rally has landed for everybody, whatever another server's clock says: a recall is `MARCH_NOT_RECALLABLE` and a join `RALLY_NOT_GATHERING`, and a base in it that joins or leaves an alliance [does so after the landing](alliances.md#when-a-change-counts). One transaction saves it for all sides, so nothing that anybody does by a slower clock changes the fight any more. The last settle of those who set out (`resourcesAt`) shows it, read with the locks above. Until then a recall counts by the server's own clock, however far ahead a base was saved.

### When a landing fails

A landing that keeps failing, or that an operator cancels, ends safely too, as if the leader had called the rally back at `arrivesAt`: everyone in it walks home from the target with every unit and without loot, and gets a `rally.returned` report dated `arrivesAt` like the one above, besides the usual `march.recalled` once home. A target base keeps everything, its garrison doesn't fight and it gets no report; a spawn stays as it is. Until then, requests of every base in the rally, of the target and of the allies stationed there get `503 ARRIVAL_PENDING`.

## Fight and return

Every participant fights with their own [stacks and snapshotted modifiers](combat.md#rally-combat) and receives the leader's rallying bonuses. Building, research, role and perk modifiers are snapshotted at rally start for the leader and at join for each joiner, not at launch. Each participant returns straight home from the target with their own survivors and losses. At their own return, the base admits wounded with its own hospital rules and files `march.fought`.

- **Spawn:** The landing is an [arrival](../arrivals.md), as [that of a march](map-encounters-marches.md#at-the-spawn): it fights once, at `arrivesAt`, and saves everyone in the rally together. A win depletes the spawn once and pays each participant the full encounter `reward` and `items`, subject to their own storage caps. A level's `rallyReward` (`{ "resources": { "alpha": 300 }, "items": { "item-a": 1 } }`) replaces both, not just the keys present.
- **Base:** The landing is an [arrival](../arrivals.md), as [that of a march](attacking-bases.md#when-it-lands): it fights once, at `arrivesAt`, and saves everyone in the rally, the defender and the allies stationed there together. A win [plunders the defender once](attacking-bases.md#base-rallies) and splits the loot by surviving load. Each participant credits only their share, subject to their own storage caps.

See [the HTTP API](../getting-started.md#rallies) for alliance rally discovery and commands.

An arriving rally keeps its actual roster so participants' return reports can include [each participant's name and avatar at return](profiles.md#public-display), plus the target if it was a base. For a cancelled rally, a returning member sees their own identity and any base target, not a combat roster. Rallies already saved as landed before this feature do not have a stored roster for their return reports.

## Deploying and going back

For rallies on spawns see [there](map-encounters-marches.md#deploying-and-going-back). Servers from before landings on bases were on the list can run beside newer ones too. One rolling deploy is enough, with rallies gathering, on their way or landed: the migration puts the landing of every rally on a base that has launched on the list, also of one that has landed without being saved for its target and everyone in it, and lets the others launch there. Nothing has to be stopped before. While both versions run, the older servers:

- can't start a rally on a base (the player gets a 500 and keeps the troops). They can join and recall any;
- answer `503 ARRIVAL_PENDING` for the bases of a rally on a base whose launch or landing is due until a newer server has processed it. So let no long time pass with only older servers after the migration.

Before going back to such a version, let no more rallies be started (a pack without `rallyWaitSeconds`), and wait until `GET /admin/arrivals` lists no `base-rally-launch` and no `rally-landing`. It can't start one on a base until the column `scheduled` of `base_attacks` may be null again (`alter table base_attacks alter column scheduled drop not null`), and what it starts then isn't on the list. The migration doesn't repair that by itself, as it runs only once: before a newer server starts again, run the migration's file by hand, in one transaction (`psql -1 -v ON_ERROR_STOP=1 -f`). It puts the rallies of that time on the list, as at the first deploy.

Servers from before the [launch](#the-launch) was an arrival either are older still. The migration that brought that in refuses to run while a rally gathers, because nothing would launch it: before a deploy from there, let no more be started, and wait as long as the longest of the pack's `rallyWaitSeconds`, and a few seconds more. Those servers can't start or join any rally beside newer ones.
