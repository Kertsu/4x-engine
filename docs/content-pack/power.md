# Power

A base's power is one public number that sums up its army and development. The pack says what everything is worth:

```jsonc
// units.json: one unit
{ "id": "knight", "trainSeconds": 90, "trainedIn": "barracks", "power": 12 }

// buildings.json and research.json: one level
{ "buildSeconds": 300, "power": 350 }
```

`power` is optional on every unit, building level and research level: a number of 0 or more, with decimals if you like, 0 when left out. Anything else stops the boot. A level's `power` is the whole worth of that level, not what it adds to the one below: a hall at level 3 counts level 3's number alone.

## What counts

- **Units:** every healthy unit the base owns, wherever it is: at home, on a march out or on its way back, gathering, in a rally (waiting or walking), and on its way to an ally, stationed there or walking home.
- **Buildings:** each built [instance](building-slots.md) at its level.
- **Research:** each research at its finished level.

What a fight killed is gone from the landing on, also while the rest of its march or [deployment](reinforcements.md) is still out, and on a [node](gathering.md) while the march goes on gathering. Units in training, [wounded](wounded-and-hospitals.md) units and units that are healing count for nothing until they are ready. Troops that allies station at a base count for the ally. [Retired](versioning.md#retiring-an-entry) units, buildings and research keep the power the pack gives them. Roles, VIP, grants, modifiers and effects never change it.

## The number

The sum is rounded to three decimals, after adding everything up, so 0.1 + 0.2 is 0.3 and not 0.30000000000000004. It is at most 9,007,199,254,740,991: up to there every whole number is exact in a client's JSON. Decimals are exact up to about a trillion.
