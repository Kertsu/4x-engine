# Resource transfers

Transfers are shipments of regular resources between allies. Packs opt in with [grants](README.md#buildings-and-units):

- `transfers` is the maximum outgoing shipments in flight at once. It defaults to 0. To let only a particular role send, give only that role the grant.
- `transferLoad` caps the sum of resources sent in one shipment, before tax. It is uncapped if no source sets it; an explicit 0 permits no load. The sender's `transferLoad` [effects](roles.md) scale the summed grant at dispatch: `floor(load × (100 + Σ percent) / 100)`, never below 0. They leave an uncapped load uncapped and a 0 at 0.
- `transferIntake` caps what a base may receive on one [game day](time.md): see [the daily limit](#the-daily-limit). No source, no limit; an explicit 0 lets it receive nothing. No effect scales it.
- All three add across base settings, the role, VIP, current building and research levels, and active perks or other extra grants: the sender's for the first two, the receiver's for `transferIntake`.

In `base.json`, `transferSpeed` is a positive number in tiles per hour. A pack must set it if any authored source grants a positive `transfers`. `transferTaxPercent` ranges from 0 to 100 and defaults to 0. The sender's [effects](roles.md) can change both.

**Deploying and going back.** Servers from before transfers landed [on time](../arrivals.md) can run beside newer ones: they can't send a shipment (the player gets a 500 and pays nothing) and don't see those sent by newer servers, which land them. The migration that brings this in refuses to run while the `transfers` table has rows, because a shipment sent before it has no arrival. So turn dispatch off first (a pack without the grant) and let maintenance on the old servers remove the rows, which it does once both bases have saved the landing and `PRUNE_MARGIN_HOURS` have passed; a row deleted earlier can be goods lost. Before going back to such a version, turn dispatch off (a pack without the grant) and wait until `GET /admin/arrivals` lists no `transfer`: an older server never lands them. It can't send any either.

## Dispatch

The receiver must be another base in the sender's current alliance, on the same [world's map](worlds.md#maps). It needs no grant or role, but may have a [daily limit](#the-daily-limit). Each shipment carries at least one regular resource in positive whole amounts; no premium resources or items. The sender pays the full load at dispatch, including amounts protected from plunder. The shipment fixes `delivered` per resource as `sent - floor(sent × tax / 100)`; tax includes the sender's effects and is clamped to 0–100 %.

Dispatch locks the sender and receiver in id order. It checks the sender's slots and the receiver's daily limit, and adds the shipment, what the receiver has received and the landing on the [list of arrivals](../arrivals.md) in one transaction, before either base can be saved past it.

Travel uses straight-line distance between base centres divided by effective speed. As with [marches](map-encounters-marches.md#marches), one leg is rounded up to whole seconds with a minimum of one second. Transfers use their own speed and slots, not units or march slots. A slot frees at `arrivesAt`, also if the landing is late. Shipments cannot be attacked or recalled.

| Error                        | Status | When                                                             |
| ---------------------------- | ------ | ---------------------------------------------------------------- |
| `TRANSFERS_NOT_ALLOWED`      | 403    | The sender has no transfer slots.                                |
| `TOO_MANY_TRANSFERS`         | 409    | All outgoing slots are occupied.                                 |
| `TRANSFER_TOO_LARGE`         | 400    | The total sent exceeds `transferLoad`.                           |
| `CANNOT_TRANSFER_TO_SELF`    | 400    | Both bases are the same.                                         |
| `DIFFERENT_MAP`              | 409    | The receiver is on another world's map; checked before the rest. |
| `NOT_SAME_ALLIANCE`          | 409    | The bases aren't in the same alliance.                           |
| `INVALID_TRANSFER_RESOURCES` | 400    | The load is empty or an amount isn't a positive safe integer.    |
| `RESOURCE_NOT_TRANSFERABLE`  | 400    | A resource is premium or unknown.                                |
| `INSUFFICIENT_RESOURCES`     | 409    | The sender can't pay the full load.                              |
| `RECEIVER_INTAKE_REACHED`    | 409    | More would arrive than the receiver may still receive today.     |

### The daily limit

`transferIntake` is the most a base may receive on one [game day](time.md), all resources together. It counts what will arrive, so after tax, on the day it is sent: a shipment on its way is in it already. Exactly the limit passes. One more is `RECEIVER_INTAKE_REACHED`, whose `intakeLeft` says how much could still arrive, and nothing is sent, paid or counted. There are no partial shipments.

- **It is checked last.** A sender hears it only for an ally, and only when everything else about the shipment is right. So it tells nothing about a base outside the alliance.
- **The receiver's grants now** decide, as if it had just been read: a build that finished or a perk that ended counts, also when nobody has saved the base since. A limit that falls below what the base has received takes nothing back.
- **Counted without a limit too**, in every pack: a base that gets a limit during the day, by a building, a role or a new pack, has what came before it counted.
- **A shipment that [goes back](#going-back) still counts** for the day it was sent. It may come back on a later day, and ends that way only when something is broken or an operator steps in, so the limit is never passed, and the receiver has its full limit again the next day.
- **Clocks that differ.** Once a server has counted for a base's new day, that day counts on every server, as for a [store limit](time.md#servers-whose-clocks-differ). A shipment that a server still in the old day sends to it then starts with the new day, at most seconds later than its clock says. So by their `sentAt`, no more than the limit is ever sent to a base on one game day.

**What players see.** `intakeLeft` is how much a base may still receive on the current game day, never below 0, or null without a limit. Its owner gets it with `GET /bases/:id/transfers`, and the members of its alliance with each member in every answer that shows them their own roster, also in `member.joined` on the [alliance feed](../live-updates.md#the-alliance-feed). `GET /alliances/:id`, which anyone may read, leaves the field out, also for a member. It is worked out on every read as the dispatch would, so a finished build and a new day show at once, but nothing tells a client that it changed. So it can be old by the time a player sends, and the dispatch decides.

A roster reads it in the one query it had before, with only the parts of a base that can give the limit in this pack, and settles nobody. For 100 members with a limit from six buildings and researches, a role and a perk, `GET /bases/:id/alliance` took about 19 ms instead of 13, with the same 12 queries.

The count is on the receiver's row (`transfer_intake`, for the day that began at `transfer_intake_day`), written under its lock. The dispatch saves nothing else of the receiver: it gets no new `version`, report or live message before the landing. It doesn't load or settle the receiver either: it reads only the parts of it that can give the limit in this pack, and counts a build that finished or a perk that ended as a settle would. So nothing [overdue](../arrivals.md#catch-up) there holds a shipment up.

**Deploying.** A server from before this limit neither counts what it sends nor changes the count. So what it sends while it runs beside newer ones isn't in that day's count. It doesn't know the grant either, so it can't boot with a pack that sets one, and takes no more requests once it notices that one is active ([within seconds](versioning.md#deploying-a-new-pack)). So activate such a pack once all servers are new.

## Landing

At `arrivesAt`, the receiver gains the post-tax cargo even if either base left the alliance. Like other resource gains, it pays debt first, then fills storage. Overflow is lost silently. Neither dispatch nor reports reveal how much the receiver had room for.

The sender gets a `transfer.sent` report and the receiver a `transfer.received` report, both dated `arrivesAt` with `{ transferId, fromBaseId, toBaseId, delivered }`. `delivered` is the post-tax cargo before storage caps or debt. Each positive delivered amount records a `resource.transferred` fact for the sender, at `arrivesAt`, for [events](events.md#facts) and [quests](quests.md).

A landing is an [arrival](../arrivals.md): it is processed once, when it happens, whether anyone reads the bases or not. Both bases are settled to `arrivesAt`, and one transaction saves what each side gains, both reports and the sender's facts, takes the arrival off the list and deletes the shipment. However late that runs, everything is dated `arrivesAt`. A request that reads or changes either base lands what is overdue first. The receiver is also pushed [`transfer.received`](notifications.md#transfers) then, if the pack turns that on.

At the same instant, a transfer lands after jobs, march returns, attacks (an attack can't take what it brings) and [event rewards](events.md) due then, and before scouts (their intel shows it). Several transfers at one instant land in the order of their ids.

The [transfer endpoints](../getting-started.md#transfers) show shipments to either owner, even after leaving the alliance. Shipments leave the list at `arrivesAt`.

## Going back

A shipment whose landing keeps failing, or that an operator cancels, [ends safely](../arrivals.md#failures): it goes back to its sender in one step, dated `arrivesAt`.

- The sender gets the full load, `sent`, so the tax too. Like other gains it pays debt first. The rest is kept in full, also above the storage cap: production of that resource then stops until there is room, and nothing is lost.
- The receiver gets nothing and loses nothing. Its base is settled to `arrivesAt` as for a landing. The shipment still counts towards its [daily limit](#the-daily-limit) for the day it was sent.
- Both get a `transfer.returned` report with `{ transferId, fromBaseId, toBaseId, returned }`, where `returned` is the full load. No fact is recorded. Nobody is pushed anything.
- Bases are never deleted. The base of a [deleted account](accounts.md#when-it-is-carried-out) stays on the map, so it receives and gets shipments back like any other.
