# Resource transfers

Transfers are shipments of regular resources between allies. Packs opt in with [grants](README.md#buildings-and-units):

- `transfers` is the maximum outgoing shipments in flight at once. It defaults to 0. To let only a particular role send, give only that role the grant.
- `transferLoad` caps the sum of resources sent in one shipment, before tax. It is uncapped if no source sets it; an explicit 0 permits no load.
- Both grants add across colony settings, the sender's role, current building and research levels, and active perks or other extra grants.

In `colony.json`, `transferSpeed` is a positive number in tiles per hour. A pack must set it if any authored source grants a positive `transfers`. `transferTaxPercent` ranges from 0 to 100 and defaults to 0. The sender's [role effects](roles.md) can change both.
