# Quests

Optional `quests.json` defines per-base quests. Without it there are no quests.

```json
{
    "quests": [
        {
            "id": "hunts",
            "reset": "daily",
            "steps": [
                {
                    "count": {
                        "on": "spawn.defeated",
                        "where": { "level": { "min": 2 } },
                        "points": 1
                    },
                    "target": 3,
                    "reward": { "resources": { "alpha": 50 } },
                    "activity": 10
                }
            ]
        }
    ]
}
```

- Each quest's `reset` is `daily`, `weekly`, or `none` (permanent). When a day and a week start is set for the whole game in [`time.json`](time.md).
- A quest can specify `requires` (a list of [requirements](README.md#requirements)) and `after` (the id of a quest with `reset: "none"`). Daily and weekly quests can unlock after a permanent quest. Quest ids are unique and chains cannot cycle.
- Each quest has one or more steps. A **count** step has a `count` rule and positive integer `target`. Rules share [event fact kinds, filters and points](events.md#templates), without event scope coefficients. A **reach** step has a nonempty `reach` list of [requirements](README.md#requirements) instead; it has no points, only the entries still `unmet`.
- Each step grants a `reward` with resources and/or items. `activity` is a nonnegative integer and defaults to 0.

A count step can use `resource.transferred` to score the sender when a [transfer](transfers.md) lands, optionally filtering by `resourceId` or counting by the post-tax `amount`.

## Progress and claims

Steps have zero-based indexes and independent goals. Facts use the period containing their occurrence and count only if the quest's `requires` and `after` are satisfied then. Once the base has been settled into a later period, by a server whose clock is ahead, facts, claims and reads use that later period instead, also on a server that is behind ([servers whose clocks differ](time.md#servers-whose-clocks-differ)). A reach goal checks the base's current building and research levels when read or claimed, including levels reached before the quest unlocked.

An unlocked quest's reached steps can be claimed once each, in any order. An `after` gate opens permanently once all steps of the immediate predecessor have been manually claimed. The final claim's fact can score in the newly unlocked quest.

Daily and weekly periods include their start but not their end. On the next settle, the engine catches up on crossed resets in order. At each reset it credits any reached, unclaimed count steps and any unclaimed reach steps met while unlocked just before the boundary. Work finishing exactly at a reset belongs to the new period. An idle base can still meet reach goals in each elapsed period. A `none` quest never resets or auto-delivers.

Delivery files one `quest.rewarded` report per quest and expired period that paid a reward, dated at the boundary. Its payload is `{ questId, periodStart, steps, reward: { resources, items } }`; `steps` lists the zero-based indexes paid. Resources credit up to their [storage caps](README.md#resources); items credit in full. Delivery does not record a claim or award activity. Use a new quest id if changing the cadence or reordering existing steps.

Count points and claims are stored by base, quest id and period start in `quest_progress`. Count-step claims keep their target and exactly what was credited, including debt paid. The [prune pass](pruning.md#quest-periods) removes only expired periods the base has settled and saved.

A [refund](receipts.md#refunds) subtracts its saved points in the current period, including permanent quests. A paid step that falls below its saved target is revoked and can be earned again; the server takes back the saved credit and records any resource shortfall as debt. Expired periods and legacy claims without a saved credit are left paid. Revocation does not undo historical `quest.claimed` facts or relock a successor already unlocked.

## Daily chest recipe

Give ordinary steps `activity` (for example, 10 on the hunt above). Add a separate daily quest with count steps that sum activity from `quest.claimed`. Each step uses the same rule but a different target. Leave chest-step activity at its default of 0 so opening a chest doesn't advance the bar.

```json
{
    "id": "daily-chests",
    "reset": "daily",
    "steps": [
        {
            "count": { "on": "quest.claimed", "points": { "per": "activity", "points": 1 } },
            "target": 10,
            "reward": { "resources": { "alpha": 50 } }
        },
        {
            "count": { "on": "quest.claimed", "points": { "per": "activity", "points": 1 } },
            "target": 30,
            "reward": { "resources": { "alpha": 200 } }
        }
    ]
}
```
