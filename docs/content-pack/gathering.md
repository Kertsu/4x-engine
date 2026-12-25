# Gathering

A march can gather at a node instead: `POST /bases/:id/marches` with `{ nodeId, army }` (`UNKNOWN_NODE`, 400, for an id the pack doesn't have). Sending works as for a spawn (limits, units leave at once, travel), and the march has `nodeId` and the node's tile as `target`. It goes to the node on its base's [world's map](worlds.md#maps): every world's nodes have a state of their own.

## On the node

The first march to arrive takes the node and gathers its resource at `ratePerHour`, raised by the sender's `gatherSpeed` [effects](roles.md) for any resource and for the node's resource, until it carries all it can or the node runs dry, then leaves and walks home one leg. What it can carry is `carryCapacity` of its units: the sum of their `load`, raised by the sender's `load` effect. Both are the sender's when the march is sent, so a level that finishes while it is out changes neither. Gathered is `min(capacity, left in the node, rate × time on the node)`, rounded down when it leaves; nothing ticks, it is worked out at that moment. While it gathers the march has phase `gathering`, no `result`, and a `returnsAt` that is an estimate: a fight or a recall can change it. At `returnsAt` it adds what it gathered, up to the resource's [storage cap](README.md#resources), and files a `march.gathered` report whose `result` is `{ outcome: "gathered", gathered, losses }` and whose payload has `nodeId`. It also records a `resource.gathered` fact for each resource it brought, with the node's `level` (optional, default 1), which events can score (see [Timed events](events.md)).

## One pool per node

Every march to the node on one world's map draws on the same `amount`; the same node on another world's map has its own. The pool only loses what marches carry away; once that empties it, the node refills to `amount` `respawnSeconds` after the march left, and until then a march that arrives finds `{ "outcome": "no-target" }` and comes home. A node a march left partly full stays as it is.

## Two marches on one node fight

A march that arrives while another base's march holds the node fights its survivors, with each side's snapshotted modifiers (the arriving march attacks). If it wins, it takes the node and starts gathering with its own survivors, and the loser leaves with what it had gathered, up to what its survivors can carry; whatever it can't carry stays in the node. A fight is only won once the other side has no units standing, so today a beaten holder has no survivors and carries nothing (`gathered: {}`); the rule matters once combat lets a side lose with units left. A loss or draw sends the arriving march home with a `march.fought` report; the holder keeps the node and what it had, as far as its survivors can carry, and goes on gathering. Losses die, except those wounded (see [Wounded and hospitals](wounded-and-hospitals.md)). A march that arrives while a march of its own base, or of a base in the same alliance at that moment (see [Alliances](alliances.md)), holds the node doesn't fight: it gets `{ "outcome": "occupied" }` and comes home. Alliance is judged at the arrival, not when the march was sent, so joining while a march is on its way lets it share, and leaving makes it fight.

## Attacking a gatherer

To attack another base's gathering march, send a march to its node: the fight above is the attack, and a winner takes the node and gathers. A base's shield covers only the base, not its marches on nodes. The holder gets a `march.attacked` report for each fight it defends, dated the fight, with payload `{ marchId, attackerBaseId, nodeId, result, lost }`. `result` is the arriving march's `fought` result, and `lost` is what the holder had gathered but could no longer carry. The report id is the attacker's march id. It is saved with the fight, once.

Its `profiles` maps the attacker's base ID to its [name and avatar at the fight](profiles.md#public-display).

## Recall

An outbound march is recalled [as usual](map-encounters-marches.md#recall): it takes its arrival off the list, and the node never hears of it. A gathering march can also be walked home: it leaves the node at once, inside the request, with what it has gathered, and takes one leg back. What was due at the node or for the base by then comes first, also when nobody has processed it: a holder can't walk away from an enemy that has landed, nor from being done. So a recall in the very millisecond of a landing comes after it. A recall by a server whose clock is a few seconds behind comes wholly before such a moment, or finds it done (`MARCH_NOT_RECALLABLE`).

## On time

Two things happen at a node, each an [arrival](../arrivals.md) on the list at the node's point on its [world's map](worlds.md#maps), so one comes after the other, by time and then by id:

- **A march reaches it** (`node-march`), at `arrivesAt`. It lists the march's base, and involves the base whose march holds the node then. One transaction saves both marches, the holder's report, the node, and when the gathering there ends.
- **A march is done with gathering** (`gathering-end`): it carries all it can, or the node is empty. That frees the node and starts the way home. Each node that is held has exactly one of these on the list: when a fight changes the holder, or what it can carry, the same transaction puts another in its place, and a recall takes it off. At the same instant it comes before marches reaching the node, so a march that leaves at the moment another arrives is gone by then.

**What is kept of a node** is one row of `map_points` for each world and node, once a march has reached it: when it is back (`back_at`), what is left (`left`, null for a node that is full), the march that holds it (`holder`: its survivors and losses, what it had gathered since when, its rate and what it can carry), and when something last happened there (`as_of`). Without a row, or once `back_at` has passed, it is full and free. The march keeps its losses on the node too, which its base's [power](power.md) leaves out.

**A new version of the pack** counts from the next march that takes the node on. Whoever holds it goes on by the pack of the moment it took it, until it leaves: with the rate, the resource and the `load` of its units then, through fights too, and the node it empties is back after the `respawnSeconds` of then. So a patch changes nothing of what a player saw when their march began to gather. What is left in a node that isn't full stays as it was too, also when the new `amount` is another; once it has been empty, the pack of the next march that takes it counts. A march that reaches a node that isn't in the pack finds `no-target`, and one that holds such a node still finishes there. If the node comes back, it is as it was left. Fights go by the pack of the server that processes them, as everywhere.

**Clocks.** A march to a node starts at the server's time, or at the last thing that happened there if a server whose clock is ahead has dated that later. So nothing reaches a node before what is saved there, and everybody's report tells the same story.

**Many at one node** wait for each other as they land, about 30 ms each, so ten within a second take 0.3 s, and so does whoever sends a march there meanwhile, or calls one back from it. Players who send to one node at the same time don't wait for each other.

### When an arrival fails

One that keeps failing, or that an operator cancels, [ends safely](../arrivals.md#failures). A march that was to reach the node turns around at `arrivesAt` with every unit, with the result `{ "outcome": "recalled" }`; whoever holds the node isn't disturbed. A march that was done with gathering leaves the node and walks home with what it had gathered, which is its own. Either way its base gets a `march.returned` report, dated the arrival, with `{ marchId, nodeId }`, besides the usual one once the march is home. Until then, requests of the bases in it get `503 ARRIVAL_PENDING`, as do those of whoever reaches the same node after it, and of its holder.

### Deploying and going back

Servers from before nodes kept their state can run beside newer ones, and one rolling deploy is enough. Nothing has to be stopped before: the migration puts every march to a node on the list that has no result yet. It can't tell what is left of a node or who holds it, as that would take a replay of all that happened there. So every node is full and free after it, and what is on its way meets there as ever. A march that had reached its node by then (or is at most 5 seconds away) gathers from its arrival on as if it had a full node to itself, for as long as it can, which is no less than it had; so nobody loses what they gathered or a fight nobody has saved. Nobody can attack it there (its arrivals have a point of their own, `node:<id>:<march id>`), and it may be out for longer than its player saw. That includes one whose player had seen it beaten or turned away, as long as nothing had saved that; what it had lost in fights that were saved stays lost. All those at a node by then are processed first, about 30 a second on each newer server, and what falls due meanwhile, such as an attack, is late by as much, unless somebody asks for it: with 10,000 of them about 5 minutes. So deploy when few are gathering. While both versions run, the older servers:

- can't send a march to a node, nor call one back that gathers (the player gets a 500 and nothing is lost). They can call back one on its way;
- show every node as full and free on their map, and may show a wrong `returnsAt` for a march that has fought on its node, whose losses count in its base's power until it leaves. What it brings home, and when, isn't changed by that;
- can't save a base with two marches that had both reached the same node, until one of them has left it: its player gets a 500, and an arrival of that base, such as an attack on it, [is tried again](../arrivals.md#failures), by a newer server too;
- answer `503 ARRIVAL_PENDING` for a base whose march is due at a node, or done there, until a newer server has processed it. So let no long time pass with only older servers after the migration.

To go back to such a version, stop every newer server, then run this in one transaction (`psql -1 -v ON_ERROR_STOP=1 -f`). Every march that gathers walks home with what it has, the older servers get those on their way, and every node is full and free again:

```sql
select pg_advisory_xact_lock(4000000001);
update marches set returns_at = date_trunc('milliseconds', now()) + (arrives_at - started_at),
    gather = gather - 'holds' - 'losses',
    result = jsonb_build_object(
        'outcome', 'gathered',
        'gathered', case when amount > 0 then jsonb_build_object(holder->>'resource', amount)
            else '{}' end,
        'losses', holder->'losses')
from (
    select holder, floor(least((holder->>'capacity')::float, "left",
        (holder->>'carried')::float + (holder->>'ratePerHour')::float / 3600
            * (1 + greatest(-99, (holder->>'speedPercent')::float) / 100)
            * greatest(0, extract(epoch from now() - (holder->>'since')::timestamptz))
    )) as amount
    from map_points where holder is not null
) as held
where id = (holder->>'marchId')::uuid;
alter table node_arrivals drop constraint node_arrivals_deployment;
insert into node_arrivals (world_id, node_id, march_id, base_id, arrives_at, army, modifiers,
    load_percent, speed_percent)
select world_id, node_id, id, base_id, arrives_at, army, modifiers,
    (gather->>'loadPercent')::float, (gather->>'speedPercent')::float
from marches where node_id is not null and result is null;
delete from arrivals where kind in ('node-march', 'gathering-end');
delete from map_points where point_id like 'node:%';
alter table marches drop constraint marches_leaves_node;
alter table map_points drop constraint map_points_holder;
alter table map_points drop column "left", drop column holder_march_id, drop column holder;
```

The migration doesn't run a second time by itself: before a newer server starts again, run its file (`…_nodes_on_time.sql`) by hand in the same way. To go back further, to a version from before [hunts were on the list](map-encounters-marches.md#deploying-and-going-back), run this first and then the statements there; on the way forward, both files in their order.
