# Scouting

Packs opt into unitless scouting with a positive `scouts` [grant](README.md#buildings-and-units). `scouts`, `scoutDetail`, and `antiScout` are nonnegative integers that sum across colony settings, roles, current building and research levels, active perks, and extra grants. All three default to 0.

In `colony.json`, set `scoutSpeed` to a positive number of tiles per hour if any source grants `scouts`. The sender's [role effects](roles.md) can change that speed. `scoutCost` lists known regular resource amounts and defaults to `{}` (free).

## Dispatch and recall

Scouts use their own slots, not march slots. No slots granted means `SCOUTING_NOT_ALLOWED` (403); a full allotment means `SCOUT_LIMIT_REACHED` (409). Dispatch pays the entire cost (`INSUFFICIENT_RESOURCES`, 409) and ends the sender's shield perks, but keeps shields from other sources.

A missing target or the sender itself is `UNKNOWN_COLONY` (400). An alliance-mate is `ALLIED_TARGET` (409), and a shielded target is `TARGET_SHIELDED` (409). The trip is centre to centre in a straight line. Each leg takes distance divided by the dispatch speed, rounded up to whole seconds, at least one second. The slot stays occupied until `returnsAt`, not just until arrival.

Before `arrivesAt`, a scout can turn around and take exactly as long to return as it has walked. Recall does not refund the cost. A scout that is already returning or back cannot be recalled (`SCOUT_NOT_RECALLABLE`, 409).
