# Rallies

A rally shares one fight at a spawn or another base. The leader must be in an alliance and chooses one of the positive waits in `base.json` (for example, `"rallyWaitSeconds": [30, 60, 120]`). Omit the list to disable starting rallies. No joiners are required. An encounter level can set `"rallyOnly": true` to reject ordinary marches with `RALLY_REQUIRED`.

The leader and each joiner use one of their own march slots and obey their own `marchSize`. `rallySize` is a separate grant: the leader's total at start caps the whole rally, including their own units. An unset grant means no cap. Only one join per base per rally, even after recall, and a leader cannot join their own rally. Recalled troops no longer occupy rally capacity, but their own march slot stays busy until they return.

## Gathering and launch

A rally walks on its leader's [world's map](worlds.md#maps), and every participant must stand on that map: a base target on another one is `DIFFERENT_MAP` (409) at start, as for an attack, and so is a joiner on another map, checked after `OWN_RALLY` and `NOT_ALLIED`. Joining requires current membership in the rally's alliance. Joiners walk to the leader's base and must reach it by `launchAt`. At `launchAt`, the rally travels from the leader's centre to the target at the usual map speed (to the centre for a base). The single spawn arrival or base attack is written at start, together with [the launch](#the-launch). While gathering, the roster shows all non-recalled joins, including those still travelling.

Before launch, a joiner can recall their troops, and the leader can cancel the whole rally. A joiner walks back the way they came, or from the leader if already there. The leader's troops are still home. After launch and before arrival, only the leader can recall the whole rally. The leader reverses the travelled leg; joiners walk straight home from the rally's position at recall. A recalled or cancelled rally never fights.

### The launch

The launch is an [arrival](../arrivals.md) at `launchAt`, on the list from the start of the rally. It lists the leader, every joiner and the target, a base or the spawn's point on its map. A join adds the joiner, a joiner's recall takes it off, and the leader's cancel removes the launch, each in the transaction of that request.

When it is processed, it checks who is in the rally's alliance at `launchAt`, however late that is: a leader who has left cancels the rally, and a joiner who has left turns back. It saves the roster once, and from then on nothing changes who is in the rally: not a leave, a kick or a disband, nor a join. The landing reads that roster and nothing else. Leaving at the very moment of the launch is too late, and so is joining the alliance then.

The landing itself is still [worked out when somebody looks](attacking-bases.md#rallies-are-still-worked-out-when-read), but never before the launch: the bases it lists are settled no further than the launch until that is processed, and a settle of any other base that meets the rally's landing at a spawn processes the launch first.

### When a launch fails

A launch that keeps failing, or that an operator cancels, [ends safely](../arrivals.md#failures): nobody sets out. Everyone in the rally walks home from the leader at `launchAt` with all they brought, and gets a `rally.returned` report dated `launchAt` with `{ rallyId, leaderBaseId, targetBaseId, spawnId }`, besides the usual `march.recalled` once home. The target gets no report, and the rally leaves its view; a spawn stays as it is. Until then, requests of every base in the rally and of its target get `503 ARRIVAL_PENDING`.

### Locks and clocks

Rally writes lock the alliance first, then the affected bases in id order: the leader, the joiners, and the defender for a base rally. A membership change locks the bases of a rally on its way only when that has launched and the changing base is its leader or its target: whether those two are allied counts at the landing, which everybody in the roster still works out ([#493](https://github.com/Kertsu/4x-engine/issues/493)). Before that, the changing base's own lock is enough, as the launch takes it too. A joiner who leaves locks nobody else. Writes take effect at the clock time after locking. Concurrent joins cannot both claim the last space.

With several servers, a rally or a join may start a little later than another server's clock says it is. It counts there from the moment it is saved, as it stands at its start: in the list and in the defender's view, for the capacity and for a recall. Troops recalled before their start are home at once.

A server whose clock is ahead also launches a rally a little early. From then on it has launched for everybody: a join is `RALLY_NOT_GATHERING`, a joiner's recall `MARCH_NOT_RECALLABLE`, the leader's recall counts from `launchAt`, and a base that leaves or joins the rally's alliance does so after the launch. So has a rally that still gathers once a base that such a server has saved past `launchAt` asks to join it: that base would come to the launch too late, so the launch is processed first.

Such a server also saves a landing a little early. From the first participant or target that is saved past it, the rally has landed for everybody, whatever another server's clock says: a recall is `MARCH_NOT_RECALLABLE` and a join `RALLY_NOT_GATHERING`, and a base that joins or leaves an alliance [does so after the landing](alliances.md#when-a-change-counts). The base's last settle (`resourcesAt`) shows it, read with the locks above. Until then a recall counts by the server's own clock, however far ahead a base was saved. This covers neither what the target itself still does by a slower clock, such as changing its garrison, nor what an ally stationed there was told of the fight.

## Fight and return

Every participant fights with their own [stacks and snapshotted modifiers](combat.md#rally-combat) and receives the leader's rallying bonuses. Building, research, role and perk modifiers are snapshotted at rally start for the leader and at join for each joiner, not at launch. Each participant returns straight home from the target with their own survivors and losses. At their own return, the base admits wounded with its own hospital rules and files `march.fought`.

- **Spawn:** A win depletes the spawn once and pays each participant the full encounter `reward` and `items`, subject to their own storage caps. A level's `rallyReward` (`{ "resources": { "alpha": 300 }, "items": { "item-a": 1 } }`) replaces both, not just the keys present.
- **Base:** A win [plunders the defender once](attacking-bases.md#base-rallies) and splits the loot by surviving load. Each participant credits only their share, subject to their own storage caps.

See [the HTTP API](../getting-started.md#rallies) for alliance rally discovery and commands.

An arriving rally keeps its actual roster so participants' return reports can include [each participant's name and avatar at return](profiles.md#public-display), plus the target if it was a base. For a cancelled rally, a returning member sees their own identity and any base target, not a combat roster. Rallies already saved as landed before this feature do not have a stored roster for their return reports.

## Deploying and going back

Servers from before the launch was an arrival can run beside newer ones, and one deploy is enough. They can't start or join a rally (the player gets a 500 and keeps the troops), they can recall and cancel one (but get a 500 that saves nothing in the seconds after a newer server whose clock is ahead has launched it), and they answer `503 ARRIVAL_PENDING` for its bases from `launchAt` until a newer server has launched it. After that they work the landing out from the joins and the alliance history, which say the same as the roster. So don't run maintenance with a margin near 0 while both run: it may delete history that only they still read.

The migration that brings this in refuses to run while a rally gathers, because nothing would launch it. So before the deploy, let no more be started: a pack without `rallyWaitSeconds` does that. Then wait as long as the longest of its waits, and a few seconds more. Rallies that have launched stay on their way: the migration saves the roster of each, also of those that have landed, from the same history as before.

Before going back to such a version, let no more be started either, and wait until `GET /admin/arrivals` lists no `rally-launch`. It can't start or join any until the columns `launch_id` and `launched` of `rallies` and `launched` of `rally_joins` are dropped. A spawn that stays down for longer than `PRUNE_MARGIN_HOURS` may be up too soon there: if the leader of the last rally on it has left the alliance since, maintenance may have deleted the history that this version works the fight out from. The migration doesn't bring them back, as it runs only once: before a newer server starts again, wait once more until no rally gathers, and run the migration's file by hand, or every rally started there fails with a 500. Run it in one transaction that ends at the first error (`psql -1 -v ON_ERROR_STOP=1 -f`): statement by statement, its lock fails and its refusal stops nothing.
