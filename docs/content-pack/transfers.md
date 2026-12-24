# Resource transfers

Transfers are shipments of regular resources between allies. Packs opt in with [grants](README.md#buildings-and-units):

- `transfers` is the maximum outgoing shipments in flight at once. It defaults to 0. To let only a particular role send, give only that role the grant.
- `transferLoad` caps the sum of resources sent in one shipment, before tax. It is uncapped if no source sets it; an explicit 0 permits no load. The sender's `transferLoad` [effects](roles.md) scale the summed grant at dispatch: `floor(load × (100 + Σ percent) / 100)`, never below 0. They leave an uncapped load uncapped and a 0 at 0.
- Both grants add across base settings, the sender's role, current building and research levels, and active perks or other extra grants.

In `base.json`, `transferSpeed` is a positive number in tiles per hour. A pack must set it if any authored source grants a positive `transfers`. `transferTaxPercent` ranges from 0 to 100 and defaults to 0. The sender's [effects](roles.md) can change both.

**Deploying and going back.** Servers from before transfers landed [on time](../arrivals.md) can run beside newer ones: they can't send a shipment (the player gets a 500 and pays nothing) and don't see those sent by newer servers, which land them. The migration that brings this in refuses to run while the `transfers` table has rows, because a shipment sent before it has no arrival. So turn dispatch off first (a pack without the grant) and let maintenance on the old servers remove the rows, which it does once both bases have saved the landing and `PRUNE_MARGIN_HOURS` have passed; a row deleted earlier can be goods lost. Before going back to such a version, turn dispatch off (a pack without the grant) and wait until `GET /admin/arrivals` lists no `transfer`: an older server never lands them. It can't send any either.

## Dispatch

The receiver must be another base in the sender's current alliance, on the same [world's map](worlds.md#maps). It needs no grant or role. Each shipment carries at least one regular resource in positive whole amounts; no premium resources or items. The sender pays the full load at dispatch, including amounts protected from plunder. The shipment fixes `delivered` per resource as `sent - floor(sent × tax / 100)`; tax includes the sender's effects and is clamped to 0–100 %.

Dispatch locks the sender and receiver in id order. It checks the sender's slots, and adds the shipment and its landing on the [list of arrivals](../arrivals.md) in one transaction, before either base can be saved past it.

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

## Landing

At `arrivesAt`, the receiver gains the post-tax cargo even if either base left the alliance. Like other resource gains, it pays debt first, then fills storage. Overflow is lost silently. Neither dispatch nor reports reveal how much the receiver had room for.

The sender gets a `transfer.sent` report and the receiver a `transfer.received` report, both dated `arrivesAt` with `{ transferId, fromBaseId, toBaseId, delivered }`. `delivered` is the post-tax cargo before storage caps or debt. Each positive delivered amount records a `resource.transferred` fact for the sender, at `arrivesAt`, for [events](events.md#facts) and [quests](quests.md).

A landing is an [arrival](../arrivals.md): it is processed once, when it happens, whether anyone reads the bases or not. Both bases are settled to `arrivesAt`, and one transaction saves what each side gains, both reports and the sender's facts, takes the arrival off the list and deletes the shipment. However late that runs, everything is dated `arrivesAt`. A request that reads or changes either base lands what is overdue first. The receiver is also pushed [`transfer.received`](notifications.md#transfers) then, if the pack turns that on.

At the same instant, a transfer lands after jobs, march returns, attacks (an attack can't take what it brings) and [event rewards](events.md) due then, and before scouts (their intel shows it). Several transfers at one instant land in the order of their ids.

The [transfer endpoints](../getting-started.md#transfers) show shipments to either owner, even after leaving the alliance. Shipments leave the list at `arrivesAt`.

## Going back

A shipment whose landing keeps failing, or that an operator cancels, [ends safely](../arrivals.md#failures): it goes back to its sender in one step, dated `arrivesAt`.

- The sender gets the full load, `sent`, so the tax too. Like other gains it pays debt first. The rest is kept in full, also above the storage cap: production of that resource then stops until there is room, and nothing is lost.
- The receiver gets nothing and loses nothing. Its base is settled to `arrivesAt` as for a landing.
- Both get a `transfer.returned` report with `{ transferId, fromBaseId, toBaseId, returned }`, where `returned` is the full load. No fact is recorded. Nobody is pushed anything.
- Bases are never deleted. The base of a [deleted account](accounts.md#when-it-is-carried-out) stays on the map, so it receives and gets shipments back like any other.
