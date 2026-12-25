# Gathering

A march can gather at a node instead: `POST /bases/:id/marches` with `{ nodeId, army }` (`UNKNOWN_NODE`, 400, for an id the pack doesn't have). Sending works as for a spawn (limits, units leave at once, travel), and the march has `nodeId` and the node's tile as `target`. It goes to the node on its base's [world's map](worlds.md#maps): every world's nodes have a state of their own.

## On the node

The first march to arrive takes the node and gathers its resource at `ratePerHour`, raised by the sender's `gatherSpeed` [effects](roles.md) for any resource and for the node's resource, until it carries all it can or the node runs dry, then leaves and walks home one leg. What it can carry is `carryCapacity` of its units: the sum of their `load`, raised by the sender's `load` effect. Both are the sender's when the march is sent, so a level that finishes while it is out changes neither. Gathered is `min(capacity, left in the node, rate × time on the node)`, rounded down when it leaves. While it gathers the march has phase `gathering`, no `result`, and a `returnsAt` that is an estimate: a fight or a recall can change it. At `returnsAt` it adds what it gathered, up to the resource's [storage cap](README.md#resources), and files a `march.gathered` report whose `result` is `{ outcome: "gathered", gathered, losses }` and whose payload has `nodeId`. It also records a `resource.gathered` fact for each resource it brought, with the node's `level` (optional, default 1), which events can score (see [Timed events](events.md)).

## One pool per node

Every march to the node on one world's map draws on the same `amount`; the same node on another world's map has its own. The pool only loses what marches carry away; once that empties it, the node refills to `amount` `respawnSeconds` after the march left, and until then a march that arrives finds `{ "outcome": "no-target" }` and comes home. A node a march left partly full stays as it is.

## Two marches on one node fight

A march that arrives while another base's march holds the node fights its survivors, with each side's snapshotted modifiers (the arriving march attacks). If it wins, it takes the node and starts gathering with its own survivors, and the loser leaves with what it had gathered, up to what its survivors can carry; whatever it can't carry stays in the node. A fight is only won once the other side has no units standing, so today a beaten holder has no survivors and carries nothing (`gathered: {}`); the rule matters once combat lets a side lose with units left. A loss or draw sends the arriving march home with a `march.fought` report; the holder keeps the node and what it had, as far as its survivors can carry, and goes on gathering. Losses die, except those wounded (see [Wounded and hospitals](wounded-and-hospitals.md)). A march that arrives while a march of its own base, or of a base in the same alliance at that moment (see [Alliances](alliances.md)), holds the node doesn't fight: it gets `{ "outcome": "occupied" }` and comes home. Alliance is judged at the arrival, not when the march was sent, so joining while a march is on its way lets it share, and leaving makes it fight.

## Attacking a gatherer

To attack another base's gathering march, send a march to its node: the fight above is the attack, and a winner takes the node and gathers. A base's shield covers only the base, not its marches on nodes. The holder gets a `march.attacked` report for each fight it defends, dated the fight, with payload `{ marchId, attackerBaseId, nodeId, result, lost }`. `result` is the arriving march's `fought` result, and `lost` is what the holder had gathered but could no longer carry. The report id is the attacker's march id. Like everything on a node, it comes from replaying the node's rows, so it is the same whichever base is read first. Each fight files it once, even though a gathering march is replayed on every settle: the march keeps the ids of the attacks it has reported, in `gather.reportedAttackIds` on its row. Until the march has left the node, that also holds for an attack the holder couldn't see yet when it last settled, because the attacker's request was still being saved.

Its `profiles` maps the attacker's base ID to its [name and avatar at the fight](profiles.md#public-display).

## Recall

An outbound march is recalled as usual. A gathering march can also be walked home: it leaves the node now with what it has gathered and takes one leg back; its arrival row gets `recalled_at` set to now, so later replays see it leave then.

## Worked out when read

Node state is never stored. Sending a march writes an arrival row `(worldId, nodeId, marchId, baseId, arrivesAt, army, modifiers, loadPercent, speedPercent)`, with the world whose map the march walks on, and a node's state on that map at any moment is replayed from the arrivals there in `arrivesAt` then march-id order: who holds it, every fight, each march's departure and what it carried, the pool and when it refills. A march's end time is worked out from those rows when it is read, so nothing ticks. Who is allied comes from the membership history of the bases in those rows. Every row and every membership change is written before the moment it affects (an arrival when the march is sent, a recall at the time of the recall, a join or leave just after the moment it is made), so every reader replays the same list and gets the same results, whichever base is read first. Rows no replay can need again are pruned (see [Pruning arrival rows](pruning.md)). Only two things of a replay are kept on a march that still gathers: the fights it has reported, and the units it has lost there, which its base's [power](power.md) leaves out.
