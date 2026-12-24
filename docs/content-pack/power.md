# Power

A base's power is one public number that sums up its army and development. Every player sees it as `power` in the base's [public profile](profiles.md#public-display), always there, also when it is 0. Reports don't keep it. The pack says what everything is worth:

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

## When it is worked out

Every save of a base works its power out anew and stores it on the base's row (`bases.power`) with the moment the base is settled to (`power_as_of`). So it follows the player's own actions, and what others and the engine do that saves the base: an ally's build help, an operator's reset, a refund or its reversal, maintenance. Between two saves nothing changes it. A base nobody touches lags: units that finished training, or fell at an ally or on a march meanwhile, count from its next save on.

- **A new pack** counts at each base's next save, so for a while bases are measured by both. Nothing is filled in after a deploy, and a base from before power existed has 0 until its next save (`power_as_of` is null).
- **A server of the version before**, running beside a new one during a deploy, doesn't know the columns. What it saves keeps the power and the time of the last save by a new server, or 0, until a new server saves the base. If its clock was ahead and it saved past a fight on a node, what the holder lost there counts until the clock of a new server that saves the base has reached that fight.
- **A clock that is behind.** A server whose clock is behind a base's last save can send a march so short a way that it lands before that save. What falls there counts until the next save by a server whose clock has reached the landing, though `power_as_of` is later.

## An alliance's power

An alliance's `power` is the sum of its current members' power, each as that base's last save stored it. The alliance itself (`GET /alliances/:id`, a base's own alliance, and the answer to a change of the alliance) shows it, and so does the [browser](alliances.md#browser), which lists the strongest first. It is always there, and 0 in a pack that gives none.

It is worked out on every read and stored nowhere, so it follows a save of a member, a join, a leave and a kick at once, and lags only as far as its members do. The database adds the decimals up exactly: 0.1 and 0.2 make 0.3, and an alliance's `power` is what the `profile.power` of its `members` in the same answer add up to. A sum above 9,007,199,254,740,991 is shown as the nearest number a client's JSON can hold.

A server of the version before leaves the field out. So does the repeat of a request that such a server answered.
