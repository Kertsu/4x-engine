# Reinforcements

A base can send combat-capable troops to another base in its alliance (`NOT_ALLIED`, 409; self is `UNKNOWN_BASE`, 400) on the same [world's map](worlds.md#maps) (`DIFFERENT_MAP`, 409, checked before the alliance). Troops leave home at send, use one of the sender's march slots and obey its `marchSize`. Sending does not end the sender's shield and is allowed under the host's shield. The deployment walks centre to centre and stays stationed on arrival until recalled.

The host's `garrisonCapacity` sums like `marchSize`. It counts allied troops travelling to or stationed at the host, not the host's own units. An unset cap is unlimited; `0` disables receiving reinforcements. A send past the cap fails with `GARRISON_FULL` (409). Later grant changes never evict troops. A sender can have only one active deployment to each host (`ALREADY_REINFORCING`, 409); a wiped-out one no longer counts.

Either base can recall the deployment. Travelling troops turn back and take as long to return as they have walked; stationed troops walk home for one full leg. When a base leaves an alliance, is kicked, or the alliance disbands, every deployment sent by or to a departing base is recalled in the same change, as if its sender had called it back then. A recall counts from the latest of the server's time and both bases' last saves, so no troops leave before a fight that is [saved already](time.md#servers-whose-clocks-differ). Recall immediately frees the host's capacity and the sender–host pair. The sender's slot and troops are available again at `returnsAt`.

The deployment keeps the original army, send-time modifiers and arrival time; recall adds its own turnaround and return times, from which the way home is derived. Nothing ticks.

Sending and manual recall lock the sender and host in id order before settling either base. The send checks the pair, march slots and host capacity under those locks, and adds the deployment and its arrival on the [list of arrivals](../arrivals.md) in one transaction. Membership changes take the same base locks for every deployment they recall.

## Arriving

Reaching the host is an [arrival](../arrivals.md): it is processed once, at `arrivesAt`, whether anyone reads the bases or not. Both bases are settled to that moment, and one transaction saves them, notes that the troops have arrived (`stationed` from then on) and takes the arrival off the list. However late that runs, it counts from `arrivesAt`, and a request that needs either base processes it first. No report is filed.

The troops are stationed if the two bases are in the same alliance at `arrivesAt`, and turn back there otherwise, one full leg. Nothing else can turn them back: their room in the garrison was taken when they were sent, so they are stationed also when a grant has shrunk since.

- **Called back on the way**, by either side or because their alliance ends, the troops never arrive: that takes the arrival off the list. The end of their alliance also takes off one that is overdue and not processed yet, for example because it keeps failing: the troops count as stationed from `arrivesAt` until then. A recall processes an overdue one first, like any request, and gets `503 ARRIVAL_PENDING` while it keeps failing.
- **Called back at `arrivesAt` itself**, they arrive first and then walk home for a full leg. A server whose clock is behind can call back troops that another one has stationed already: they turn at `arrivesAt`, not before. If a fight of theirs is saved already, they turn when it ended, and keep its losses.
- **At the same instant as an attack** they arrive first and fight in it, as all others who arrive then do.

### When an arrival fails

An arrival that keeps failing, or that an operator cancels, [ends safely](../arrivals.md#failures): the troops turn back at `arrivesAt`, without losses, and are home one leg later. They take no part in an attack that lands at that instant, since it waits for their arrival. Only a rally of that instant may have fought them before, if another arrival has saved its landing; if that saved a participant or another ally but not the host, the two sides differ until [#493](https://github.com/Kertsu/4x-engine/issues/493): the host's fight is without them. Both bases get a `reinforcement.returned` report dated `arrivesAt` with `{ reinforcementId, senderBaseId, hostBaseId, units }`.

### Deploying and going back

Servers from before reinforcements arrived on time can run beside newer ones: they can't send any (the player gets a 500 and keeps the troops), they answer `503 ARRIVAL_PENDING` for the two bases from `arrivesAt` until a newer server has processed the arrival, and they can call troops back. The migration that brings this in refuses to run while troops are on their way to a host, because nothing would process their arrival; stationed and returning ones can stay. So let no more be sent (a pack with `garrisonCapacity` 0 in `base.json` and no other source of it), wait as long as the longest walk, and deploy. Before going back to such a version, do the same and wait until `GET /admin/arrivals` lists no `reinforcement`. It can't send any either.

## Defending

When an attack or [rally](rallies.md) lands on the host, every deployment stationed there (arrived by then, also at that very instant, and not recalled by then) defends with the host's garrison, after the host's own changes due at that moment. Each `(baseId, unitId)` is its own stack (see [Combat](combat.md)): an ally fights with its survivors and the `defending` and `always` modifiers fixed when it was sent, plus the host's `garrisoning` modifiers read at the landing. Travelling troops, troops recalled before the landing (before a rally's, or at that very moment), and ally `garrisoning` modifiers take no part. A recall at the very moment of a march's landing comes after it, as the request [processes the landing first](../arrivals.md#catch-up); troops that a leave, a kick or a disband sends home at that moment fight only if the landing was processed before. Plunder is taken from the host only, as before.

Each fight adds that ally's losses to the deployment; the survivors keep defending the next one. A fight that kills every unit ends the deployment: it walks home empty from the landing, one full leg, and can no longer be recalled (`REINFORCEMENT_NOT_RECALLABLE`). Its losses come home with it: at `returnsAt` the survivors rejoin the sender and the sender's own hospital admits the wounded among every unit lost (see [Wounded and hospitals](wounded-and-hospitals.md)); the rest die.

### Reports

Each `garrison.fought` report's `profiles` includes the host and the attacker (the leader for a rally) [at landing](profiles.md#public-display).

The host's `base.attacked` report adds `allyLosses: { baseId: { unitId: count } }` when allies fought. Each ally gets a `garrison.fought` report per fight, dated at the landing, with id `<attackId>:<reinforcementId>` and payload `{ reinforcementId, hostBaseId, attackId, attackerBaseId, winner, lost }`, where `attackId` is the march id, or the rally id for a rally.

### How the sender learns of a fight

The attack of a march [lands once](attacking-bases.md#when-it-lands), and involves every ally stationed there at that moment: the fight is recorded on the deployment (`defences`), and the sender's base is saved with its report in the same transaction. So a sender is never read or saved past an overdue attack on its host, and while a landing there [keeps failing](attacking-bases.md#when-a-landing-fails), its requests wait too. An ally that leaves the alliance after `arrivesAt` still fought, however late the landing is processed. From then on the sender reads its own deployments and nothing of the host, however many allies garrison each other and however long nobody plays. A server whose clock is behind the sender's last save reads their fights up to that save, so a fight the sender was saved with stays fought.

A [rally](attacking-bases.md#rallies-are-still-worked-out-when-read) is the exception until [#493](https://github.com/Kertsu/4x-engine/issues/493). Its landing is saved by the host's next save, and the sender may be read before that. While a rally has landed at a host and isn't saved, settling a sender replays that host, without saving, up to that landing and no further; afterwards the saved fight is used. The replay needs nothing from the host's allies, since each deployment carries its army, modifiers and times, fixed at send, arrival and recall. The host is [caught up](../arrivals.md#catch-up) first, so all that reached it is in what is read.

When a base is replayed only for what it has at a moment (its returns), a deployment's fights matter only through its return: a fight that wipes it out sends it home a full leg later, so only fights a leg or more before that moment are needed. A leg takes time, so every nested replay goes back to an earlier rally and the recursion ends, even for bases that reinforce each other. One settle replays each host to each such landing once, whatever way leads there.
