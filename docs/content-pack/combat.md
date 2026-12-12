# Combat

`resolveCombat(pack, attacker, defender, modifiers?)` in core takes two armies (`{ unitId: count }`) and returns `winner` (`attacker`, `defender` or `draw`), `rounds` and each side's losses. It is pure and deterministic: no randomness.

- Modifiers are applied first: `{ attacker?, defender? }`, each a list of `{ stat, percent, class?, when? }` (`stat` is `hp`, `atk`, `def` or `speed`; `when` is `always` (default), `attacking`, `defending` or `rallying`). A modifier counts for units of `class` only, if set, and only in its combat context. `rallying` never applies in an ordinary fight. Matching percentages add up: `stat × (1 + Σpercent / 100)`, floored at 0 (`INVALID_MODIFIER` if hp reaches 0). The engine doesn't care where a modifier came from. A march carries the modifiers of the colony's research, role and active perks when it was sent (see [Shared spawns](map-encounters-marches.md#shared-spawns-lazily)); a colony that is attacked fights with its own, read when the attack lands (see [Attacking colonies](attacking-colonies.md)).
- Each stack starts with an hp pool of `count × hp`. Units standing = `ceil(pool / hp)`, so a damaged unit still fights.
- Within a round, stacks strike in descending `speed` (default 0). Stacks of equal speed, on either side, strike at once; a stack wiped out before its turn deals no damage.
- A striking stack deals `standing × atk`, split over the enemy stacks by their share of remaining hp. Each target takes `share × classDamage[strikerClass][targetClass] × 100 / (100 + def)`; a missing class or table entry means 1.
- The fight ends when a side has no units standing, or after 20 rounds (a draw). Both sides wiped out, or both armies empty, is a draw; an empty side loses to any army.

`classDamage.json` is optional, e.g. `{ "ranged": { "heavy": 1.2 } }`. Every class in it must be used by some unit.

Every unit in a fight needs `stats` (`UNIT_CANNOT_FIGHT` otherwise). Balance lives in the pack's numbers. Combat is reached through marches.

## Rally combat

See [Rallies](rallies.md) for the shared spawn and colony march lifecycle.

For a rally, pass `{ leaderColonyId, participants }` instead of the attacker's army. `participants` is keyed by colony id, with `{ army, modifiers? }` for each owner. The leader must be present (`RALLY_LEADER_MISSING`); it may be the only participant. Pass the defender's modifiers in the fourth argument as usual.

Each `(colonyId, unitId)` fights as its own stack, even if several colonies send the same unit. Speed, damage split and class multipliers use those separate stacks. A stack uses its owner's snapshotted `attacking` and `always` modifiers plus the leader's snapshotted `rallying` modifiers. Class filters still apply. Joiners' `rallying` modifiers never apply; the defender never receives a `rallying` bonus.

The result has `attackerLossesByOwner: { colonyId: { unitId: count } }` instead of `attackerLosses`. The winner, rounds and defender's losses have the same shape as for an ordinary fight.

Combat does not decide which losses are wounded. At each owner's return, `admitWoundedByOwner(pack, returningColonies, attackerLossesByOwner)` returns admissions by colony id (`{ colony, admitted }` for each returning owner). It uses each owner's own [hospital](wounded-and-hospitals.md) and skips owners not supplied, so returns at different times can be processed separately. Defender admission still uses the defender's losses when the attack lands.
