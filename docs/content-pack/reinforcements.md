# Reinforcements

A base can send combat-capable troops to another base in its alliance (`NOT_ALLIED`, 409; self is `UNKNOWN_BASE`, 400) on the same [world's map](worlds.md#maps) (`DIFFERENT_MAP`, 409, checked before the alliance). Troops leave home at send, use one of the sender's march slots and obey its `marchSize`. Sending does not end the sender's shield and is allowed under the host's shield. The deployment walks centre to centre and stays stationed on arrival until recalled.

The host's `garrisonCapacity` sums like `marchSize`. It counts allied troops travelling to or stationed at the host, not the host's own units. An unset cap is unlimited; `0` disables receiving reinforcements. A send past the cap fails with `GARRISON_FULL` (409). Later grant changes never evict troops. A sender can have only one active deployment to each host (`ALREADY_REINFORCING`, 409); a wiped-out one no longer counts.

Either base can recall the deployment. Travelling troops turn back and take as long to return as they have walked; stationed troops walk home for one full leg. When a base leaves an alliance, is kicked, or the alliance disbands, every deployment sent by or to a departing base is recalled in the same change, as if its sender had called it back then. A recall counts from the latest of the server's time and both bases' last saves, so no troops leave before a fight that is [saved already](time.md#servers-whose-clocks-differ). Recall immediately frees the host's capacity and the sender–host pair. The sender's slot and troops are available again at `returnsAt`.

The deployment keeps the original army, send-time modifiers and arrival time; recall adds its own turnaround and return times. Stationing and returning are derived from these times. Nothing ticks.

Sending and manual recall lock the sender and host in id order before settling either base. The send checks the pair, march slots and host capacity under those locks. Membership changes take the same base locks for every deployment they recall.

## Defending

When an attack or [rally](rallies.md) lands on the host, every deployment stationed there (arrived by `arrivesAt` and not recalled by then) defends with the host's garrison, after the host's own changes due at that moment. Each `(baseId, unitId)` is its own stack (see [Combat](combat.md)): an ally fights with its survivors and the `defending` and `always` modifiers fixed when it was sent, plus the host's `garrisoning` modifiers read at the landing. Travelling troops, troops recalled at or before the landing, and ally `garrisoning` modifiers take no part. Plunder is taken from the host only, as before.

Each fight adds that ally's losses to the deployment; the survivors keep defending the next one. A fight that kills every unit ends the deployment: it walks home empty from the landing, one full leg, and can no longer be recalled (`REINFORCEMENT_NOT_RECALLABLE`). Its losses come home with it: at `returnsAt` the survivors rejoin the sender and the sender's own hospital admits the wounded among every unit lost (see [Wounded and hospitals](wounded-and-hospitals.md)); the rest die.

### Reports

Each `garrison.fought` report's `profiles` includes the host and the attacker (the leader for a rally) [at landing](profiles.md#public-display).

The host's `base.attacked` report adds `allyLosses: { baseId: { unitId: count } }` when allies fought. Each ally gets a `garrison.fought` report per fight, dated at the landing, with id `<attackId>:<reinforcementId>` and payload `{ reinforcementId, hostBaseId, attackId, attackerBaseId, winner, lost }`, where `attackId` is the march id, or the rally id for a rally.

### Lazy, deterministic resolution

The host's settle lands each attack and records each ally's fight on the deployment (`defences`); its saves store them. The sender's state depends on those fights, so settling the sender reads them as attackers read their results (see [Attacking bases](attacking-bases.md#lazy-deterministic-resolution)): if the host is saved past the moment needed, its stored fights are used; if not, the host is replayed to that moment without saving. A server whose clock is behind the sender's last save replays it to that save, so a fight the sender was saved with stays fought. The host's replay needs nothing from its allies, since each deployment carries its army, modifiers and times, fixed at send and recall.

When a base is replayed only for what it has at a moment (its returns), a deployment's fights matter only through its return: a fight that wipes it out sends it home a full leg later, so only fights a leg or more before that moment are needed. A leg takes time, so that replay of the host is strictly earlier, and so is every nested one: the recursion always goes back in time and ends, even for two bases reinforcing each other while both are attacked. Only the first read, for everything up to now, replays a host to now itself.
