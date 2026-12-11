# Quests

Optional `quests.json` defines per-colony quests. Without it there are no quests.

```json
{
    "reset": { "offsetSeconds": 0, "weekStartsOn": "monday" },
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

- The pack-wide `reset` defaults to the example. `offsetSeconds` is an integer from 0 to 86,399 after UTC midnight. `weekStartsOn` is a lowercase weekday name. Each quest chooses `daily`, `weekly`, or `none` (permanent).
- A quest can specify `requires` (building and research levels) and `after` (another quest id). Quest ids are unique and chains cannot cycle.
- Each quest has one or more steps. A **count** step has a `count` rule and positive integer `target`. Rules share [event fact kinds, filters and points](events.md#templates), without event scope coefficients. A **reach** step has a nonempty `reach` list of building or research level requirements instead.
- Each step grants a `reward` with resources and/or items. `activity` is a nonnegative integer and defaults to 0.
