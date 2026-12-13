# VIP

`vip.json` is optional. Its `levels` array starts at level 0 with `points: 0`; each subsequent threshold is a strictly higher integer. The array index is the level and the last entry is the maximum.

```json
{
    "levels": [
        { "points": 0 },
        {
            "points": 100,
            "grants": { "marches": 1 },
            "modifiers": [{ "stat": "atk", "percent": 10 }],
            "effects": [{ "type": "load", "percent": 20 }],
            "dailyReward": { "items": { "food-crate": 1 } }
        }
    ],
    "dayResetHourUtc": 4,
    "pointsPerPremiumSpent": { "gems": 2 }
}
```

`dayResetHourUtc` is the shared game-day boundary for VIP daily rewards and sign-in streaks: an integer from 0 to 23 (default 0, midnight UTC). The optional `dailyReward` uses the usual resource and item reward shape; claiming it is a separate feature. `pointsPerPremiumSpent` maps premium resource ids to nonnegative integer rates and defaults to an empty map.
