# Scouting

Packs opt into unitless scouting with a positive `scouts` [grant](README.md#buildings-and-units). `scouts`, `scoutDetail`, and `antiScout` are nonnegative integers that sum across base settings, roles, current building and research levels, active perks, and extra grants. All three default to 0.

In `base.json`, set `scoutSpeed` to a positive number of tiles per hour if any source grants `scouts`. The sender's [effects](roles.md) can change that speed. `scoutCost` lists known regular resource amounts and defaults to `{}` (free).

## Dispatch and recall

Scouts use their own slots, not march slots. No slots granted means `SCOUTING_NOT_ALLOWED` (403); a full allotment means `SCOUT_LIMIT_REACHED` (409). Dispatch pays the entire cost (`INSUFFICIENT_RESOURCES`, 409) and ends the sender's shield perks and [beginner protection](attacking-bases.md#beginner-protection), but keeps shields from other sources.

A missing target or the sender itself is `UNKNOWN_BASE` (400), and a target on another [world's map](worlds.md#maps) is `DIFFERENT_MAP` (409), before any other check. An alliance-mate is `ALLIED_TARGET` (409), and a shielded target is `TARGET_SHIELDED` (409). The trip is centre to centre in a straight line. Each leg takes distance divided by the dispatch speed, rounded up to whole seconds, at least one second. The slot stays occupied until `returnsAt`, not just until arrival.

Before `arrivesAt`, a scout can turn around and take exactly as long to return as it has walked. Recall does not refund the cost. A scout that has landed, or is already returning or back, cannot be recalled (`SCOUT_NOT_RECALLABLE`, 409), whatever a server's clock says.

Sending and recalling lock both bases. A send adds the scout and its landing on the [list of arrivals](../arrivals.md) in one transaction, and a recall takes the landing off it.

## Landing and intel

An unrecalled scout lands once, on time, as an [arrival](../arrivals.md) that lists the sender and the target: both are settled to `arrivesAt`, the scout reads the target, and the intel, both reports and the sender's fact are saved in one transaction, however late that is. At landing, an alliance-mate or a shield blocks all intel. The target is also pushed [`scout.incoming`](notifications.md#scouts) then, if the pack turns that on. Recall skips the landing, both reports and the push, so the target never knows.

The scout sees the target after everything else that is due at `arrivesAt`: the target's own timers, reinforcements, attacks, transfers and event rewards. What was [ended](../arrivals.md#failures) instead of landing then has left nothing to see: no goods, no troops and no fight. Scouts landing together do not affect one another.

The detail level is the sender's `scoutDetail` at arrival minus the target's `antiScout` then, clamped to 0–3:

| Level | Intel                                                                                                                     |
| ----- | ------------------------------------------------------------------------------------------------------------------------- |
| 0     | Exact stored regular resources (including protected); premium balances are never shown. Also whether a garrison exists.   |
| 1     | Also the combined garrison count per unit type: `floor(count × 0.75)` through `ceil(count × 1.25)`.                       |
| 2     | Replaces ranges with exact counts, split between the target and each reinforcing sender base id.                          |
| 3     | Also building and research levels and the number of march slots occupied (including outbound reinforcements, not scouts). |

The garrison is the same force that would defend an attack: units in defending formations and surviving stationed reinforcements. Travelling or recalled reinforcements and other units at home are not part of it.

The sender gets a `scout.report` with intel and effective `level`, or `scout.blocked` with a reason. The target gets `base.scouted` with the sender's base id in either case, never the intel. All reports are dated `arrivesAt`, not `returnsAt`. Only a successful scout records the `base.scouted` fact for the sender's events and quests.

At level 3, `buildings` is `{ buildingId: [level, …] }` with the level of every instance, as in the [base view](../getting-started.md#api), and `research` is `{ researchId: level }`. A report shows what was saved at landing, so `buildings` in an older one can still be `{ buildingId: level }`.

Each report's `profiles` contains the other side's [name and avatar at landing](profiles.md#public-display). A blocked scout still captures only public identity, not intel.

### When a landing fails

A landing that keeps failing, or that an operator cancels, [ends safely](../arrivals.md#failures): the scout walks home without intel and is there at `returnsAt`, as after a landing. The sender gets a `scout.returned` report dated `arrivesAt` with `{ scoutId, targetBaseId }`, and no fact. The target gets no report and hears nothing of a visit. Until then, requests of both bases get `503 ARRIVAL_PENDING`.

### Deploying and going back

Servers from before scouts landed on time can run beside newer ones: they can't send a scout (the player gets a 500 and pays nothing), don't list those sent by newer servers and refuse to call them back (`SCOUT_NOT_RECALLABLE`), and answer `503 ARRIVAL_PENDING` for both bases from `arrivesAt` until a newer server has landed the scout. The migration that brings this in refuses to run while the `scouts` table has rows, because a scout sent before it has no arrival.

So before the deploy, let no more be sent: a pack with `"shield": 1` in the `grants` of `base.json` refuses them, and one on its way finds a shield. Then wait until the last one is home, and run maintenance on the old servers with `PRUNE_MARGIN_HOURS=0`, which saves both sides and removes the rows. Before going back to such a version, do the same and wait until `GET /admin/arrivals` lists no `scout`. It can't send any either, until the columns `lands_at` and `home_at` of `scouts` are dropped. The migration doesn't bring them back, as it runs only once: before a newer server starts again, take the steps above and add both, with their two indexes, by hand with the last four statements of the migration, or every scout sent there fails with a 500.
