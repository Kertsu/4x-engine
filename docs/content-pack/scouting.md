# Scouting

Packs opt into unitless scouting with a positive `scouts` [grant](README.md#buildings-and-units). `scouts`, `scoutDetail`, and `antiScout` are nonnegative integers that sum across colony settings, roles, current building and research levels, active perks, and extra grants. All three default to 0.

In `colony.json`, set `scoutSpeed` to a positive number of tiles per hour if any source grants `scouts`. The sender's [role effects](roles.md) can change that speed. `scoutCost` lists known regular resource amounts and defaults to `{}` (free).

## Dispatch and recall

Scouts use their own slots, not march slots. No slots granted means `SCOUTING_NOT_ALLOWED` (403); a full allotment means `SCOUT_LIMIT_REACHED` (409). Dispatch pays the entire cost (`INSUFFICIENT_RESOURCES`, 409) and ends the sender's shield perks, but keeps shields from other sources.

A missing target or the sender itself is `UNKNOWN_COLONY` (400). An alliance-mate is `ALLIED_TARGET` (409), and a shielded target is `TARGET_SHIELDED` (409). The trip is centre to centre in a straight line. Each leg takes distance divided by the dispatch speed, rounded up to whole seconds, at least one second. The slot stays occupied until `returnsAt`, not just until arrival.

Before `arrivesAt`, a scout can turn around and take exactly as long to return as it has walked. Recall does not refund the cost. A scout that is already returning or back cannot be recalled (`SCOUT_NOT_RECALLABLE`, 409).

## Landing and intel

An unrecalled scout reads the target at `arrivesAt`, after the target's changes due then. At landing, an alliance-mate or a shield blocks all intel. Recall skips the landing and both reports, so the target never knows.

The detail level is the sender's `scoutDetail` at arrival minus the target's `antiScout` then, clamped to 0–3:

| Level | Intel                                                                                                                     |
| ----- | ------------------------------------------------------------------------------------------------------------------------- |
| 0     | Exact stored resource balances (including premium and protected resources) and whether a garrison exists.                 |
| 1     | Also the combined garrison count per unit type: `floor(count × 0.75)` through `ceil(count × 1.25)`.                       |
| 2     | Replaces ranges with exact counts, split between the target and each reinforcing sender colony id.                        |
| 3     | Also building and research levels and the number of march slots occupied (including outbound reinforcements, not scouts). |

The garrison is the same force that would defend an attack: units in defending formations and surviving stationed reinforcements. Travelling or recalled reinforcements and other units at home are not part of it.

The sender gets a `scout.report` with intel and effective `level`, or `scout.blocked` with a reason. The target gets `colony.scouted` with the sender's colony id in either case, never the intel. All reports are dated `arrivesAt`, not `returnsAt`. Only a successful scout records the `colony.scouted` fact for the sender's events and quests.

## Settlement

Each report's `profiles` contains the other side's [name and avatar at landing](profiles.md#public-display). A blocked scout still captures only public identity, not intel.

Scouts capture intel after other timers due at `arrivesAt`, including attack landings, transfers and event reward delivery. Scouts landing together do not affect one another. The first side to save past arrival stores the filtered result; each side files its own report once. Enable scouts only after every server supports scouting settlement. Before rolling back to a server without it, disable new dispatches and drain outstanding scouts and their arrivals.
