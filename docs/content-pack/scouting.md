# Scouting

Packs opt into unitless scouting with a positive `scouts` [grant](README.md#buildings-and-units). `scouts`, `scoutDetail`, and `antiScout` are nonnegative integers that sum across colony settings, roles, current building and research levels, active perks, and extra grants. All three default to 0.

In `colony.json`, set `scoutSpeed` to a positive number of tiles per hour if any source grants `scouts`. The sender's [role effects](roles.md) can change that speed. `scoutCost` lists known regular resource amounts and defaults to `{}` (free).
