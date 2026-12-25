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

## Leaderboard

`GET /bases/:id/leaderboards/power` ranks the bases of the base's [home world](worlds.md#home-world) by power, and with `?scope=alliance` its alliances, for the base's owner. It works in every pack, also in one that gives no power, and has no rewards.

- `scope=base`, the default: each entry is `{ rank, baseId, power, profile }`, with the base's public profile as it is now.
- `scope=alliance`: each entry is `{ rank, allianceId, name, tag, power, memberCount }`, with the [sum](#an-alliances-power) of its members' power now. `tag` is null without one.

Most power comes first. Among equal bases it is the one whose power was worked out earlier (`power_as_of`, the moment of its last save, which moves with every save, also one that leaves the power as it is), then the lower id. A base from before power existed has power 0 and no such moment until its next save, so it stands behind every other base with 0, that is, at the very end. Among equal alliances the older one comes first, then the lower id.

It shows what is [stored](#when-it-is-worked-out): reading it locks, settles and saves nothing, also for the caller's own entry, so that may lag behind what the player sees in the base.

Every base whose home is that world is listed, also with power 0. As on the [events' leaderboards](events.md#leaderboards-and-freezing), that includes:

- one that stands on another world's map, while a visitor from another world isn't;
- one of a [banned](accounts.md#bans) account, and of a [deleted](accounts.md#when-it-is-carried-out) one, under its fallback name. They stay on the map too.

Every alliance of the world is listed too, also with power 0.

### Pages of the leaderboard

A page has 50 entries. `next` is the cursor of the following page, to be sent back as `after`, or null on the last one. `me`, on every page, is the entry of the caller's base, or of its alliance now, wherever it ranks; for alliances it is null when the base is in none.

The cursor names a place in the order, not a rank or a base, and ranks, `me` included, are those at each read. So ranks go on from page to page, and the list goes on also when the base or alliance at the cursor has moved or is gone. An entry that moves between two reads can be seen twice or not at all: one that gains or loses power (or members, for an alliance), and among equals also a base that is only saved. The next read from the start has it in its place.

### What a page costs

A page reads its own rows from an index and counts those before it, and before `me`, in the index too. Only bases with exactly the same power as the cursor's or the caller's are read one by one. In a world of 100,000 bases the first page takes about 5 ms and one after the 60,000th about 10 ms, but one among 30,000 bases with the same power about 90 ms. In a pack that gives no power all bases are equal, and every page takes about half a second there, so a client of such a game shouldn't ask for it. A world that has just opened is slow in the same way while most of its bases still have the power they started with: up to about 0.4 seconds. Right after many bases were saved the counts are slower, up to about 0.3 seconds, until Postgres has vacuumed the table, which it does by itself.

The index, `bases_home_world_power_idx`, has the world, the power, most first, and the id. The time isn't in it, though the order goes by it and equals would then be as fast as the rest, because every save changes it: Postgres could no longer save a base in place, and would add an entry to every index of `bases` each time. As it is, only a save that changes the power does that.

Every read of the alliances sums all of them up, wherever the page is. The sum reads the members' power from that index (hence the id in it), not from their rows: about 90 ms for 5,000 alliances of 20 members each, and up to about 0.35 seconds right after every member was saved. The browser's list costs the same.

So both scopes are heavy reads: a server runs only a few of those at once, all kinds together, such as the browser and the live leaderboards of events (4 with the default pool of 10 connections), and the others wait for their turn in one line. So however many players open such a list at once, saves and other reads still find a connection. A page that is fast by itself waits in that line too: at worst for `DATABASE_CONNECTION_TIMEOUT_SECONDS` (5 by default), and then it gets [`503 SERVER_BUSY`](../getting-started.md#busy-server). Once it has its turn, it may wait that long again for a connection, like any request.

## An alliance's power

An alliance's `power` is the sum of its current members' power, each as that base's last save stored it. The alliance itself (`GET /alliances/:id`, a base's own alliance, and the answer to a change of the alliance) shows it, and so does the [browser](alliances.md#browser), which lists the strongest first, and the [leaderboard](#leaderboard). It is always there, and 0 in a pack that gives none.

It is worked out on every read and stored nowhere, so it follows a save of a member, a join, a leave and a kick at once, and lags only as far as its members do. The database adds the decimals up exactly: 0.1 and 0.2 make 0.3, and an alliance's `power` is what the `profile.power` of its `members` in the same answer add up to. A sum above 9,007,199,254,740,991 is shown as the nearest number a client's JSON can hold.

A server of the version before leaves the field out. So does the repeat of a request that such a server answered.
