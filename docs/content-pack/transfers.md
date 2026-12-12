# Resource transfers

Transfers are shipments of regular resources between allies. Packs opt in with [grants](README.md#buildings-and-units):

- `transfers` is the maximum outgoing shipments in flight at once. It defaults to 0. To let only a particular role send, give only that role the grant.
- `transferLoad` caps the sum of resources sent in one shipment, before tax. It is uncapped if no source sets it; an explicit 0 permits no load.
- Both grants add across colony settings, the sender's role, current building and research levels, and active perks or other extra grants.

In `colony.json`, `transferSpeed` is a positive number in tiles per hour. A pack must set it if any authored source grants a positive `transfers`. `transferTaxPercent` ranges from 0 to 100 and defaults to 0. The sender's [role effects](roles.md) can change both.

Enable transfer grants only once every server supports landing. Before downgrading, disable dispatch and let maintenance save both sides of all remaining shipments.

## Dispatch

The receiver must be another colony in the sender's current alliance. It needs no grant or role. Each shipment carries at least one regular resource in positive whole amounts; no premium resources or items. The sender pays the full load at dispatch, including amounts protected from plunder. The shipment fixes `delivered` per resource as `sent - floor(sent × tax / 100)`; tax includes the sender's role effects and is clamped to 0–100 %.

Dispatch locks the sender and receiver in id order. It checks the sender's slots and publishes the shipment before either colony can save a settlement past its arrival.

Travel uses straight-line distance between colony centres divided by effective speed. As with [marches](map-encounters-marches.md#marches), one leg is rounded up to whole seconds with a minimum of one second. Transfers use their own speed and slots, not units or march slots. A slot frees at `arrivesAt`. Shipments cannot be attacked or recalled.

| Error                        | Status | When                                                          |
| ---------------------------- | ------ | ------------------------------------------------------------- |
| `TRANSFERS_NOT_ALLOWED`      | 403    | The sender has no transfer slots.                             |
| `TOO_MANY_TRANSFERS`         | 409    | All outgoing slots are occupied.                              |
| `TRANSFER_TOO_LARGE`         | 400    | The total sent exceeds `transferLoad`.                        |
| `CANNOT_TRANSFER_TO_SELF`    | 400    | Both colonies are the same.                                   |
| `NOT_SAME_ALLIANCE`          | 409    | The colonies aren't in the same alliance.                     |
| `INVALID_TRANSFER_RESOURCES` | 400    | The load is empty or an amount isn't a positive safe integer. |
| `RESOURCE_NOT_TRANSFERABLE`  | 400    | A resource is premium or unknown.                             |
| `INSUFFICIENT_RESOURCES`     | 409    | The sender can't pay the full load.                           |

## Landing

At `arrivesAt`, the receiver gains the post-tax cargo even if either colony left the alliance. Like other resource gains, it pays debt first, then fills storage. Overflow is lost silently. Neither dispatch nor reports reveal how much the receiver had room for.

The sender gets a `transfer.sent` report and the receiver a `transfer.received` report, both dated `arrivesAt` with `{ transferId, fromColonyId, toColonyId, delivered }`. `delivered` is the post-tax cargo before storage caps or debt. Each positive delivered amount records a `resource.transferred` fact for the sender, at `arrivesAt`, for [events](events.md#facts) and [quests](quests.md).

Nothing ticks. Each colony applies its side independently as it settles through `arrivesAt`. At the same instant, transfers land after jobs, march returns and attacks, before event deliveries. Saving a colony commits its resources, reports and scores with its settlement time, so later settlements never apply those shipments again. Maintenance settles overdue sides and prunes shipments only after both sides have saved their landing and the pruning margin has passed.

The [transfer endpoints](../getting-started.md#transfers) show shipments to either owner, even after leaving the alliance. Shipments leave the list at `arrivesAt`, whether or not either colony has saved the landing.
