# Reinforcements

A colony can send combat-capable troops to another colony in its alliance (`NOT_ALLIED`, 409; self is `UNKNOWN_COLONY`, 400). Troops leave home at send, use one of the sender's march slots and obey its `marchSize`. Sending does not end the sender's shield and is allowed under the host's shield. The deployment walks centre to centre and stays stationed on arrival until recalled. In this slice, allied troops do not fight.

The host's `garrisonCapacity` sums like `marchSize`. It counts allied troops travelling to or stationed at the host, not the host's own units. An unset cap is unlimited; `0` disables receiving reinforcements. A send past the cap fails with `GARRISON_FULL` (409). Later grant changes never evict troops. A sender can have only one active deployment to each host (`ALREADY_REINFORCING`, 409).

Either colony can recall the deployment. Travelling troops turn back and take as long to return as they have walked; stationed troops walk home for one full leg. When a colony leaves an alliance, is kicked, or the alliance disbands, every deployment sent by or to a departing colony is recalled in the same change, as if its sender had called it back then. Recall immediately frees the host's capacity and the sender–host pair. The sender's slot and troops are available again at `returnsAt`.

The deployment keeps the original army, send-time modifiers and arrival time; recall adds its own turnaround and return times. Stationing and returning are derived from these times. Nothing ticks.
