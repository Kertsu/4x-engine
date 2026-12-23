# VIP

`vip.json` is optional. Its `levels` array starts at level 0 with `points: 0`; each subsequent threshold is a strictly higher integer. The array index is the level and the last entry is the maximum, so a patch [can only add levels at the end](versioning.md#lists-only-grow).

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
    "pointsPerPremiumSpent": { "gems": 2 }
}
```

The optional `dailyReward` uses the usual resource and item reward shape. It can be claimed once per game day, which starts at the hour set in [`time.json`](time.md). A claim that a server whose clock is ahead made on the next day already counts as today's on a server that is behind ([servers whose clocks differ](time.md#servers-whose-clocks-differ)). `pointsPerPremiumSpent` maps premium resource ids to nonnegative integer rates and defaults to an empty map.

Bases start at 0 VIP points. Use a [`vipPoints` item](items.md), claim configured [sign-in streak](sign-in.md) points, or spend premium currency on a successful [store purchase](store.md) with a configured rate. Receiving currency does not award points. Points never expire or decrease, and points above the last threshold are kept so an extended ladder applies immediately.

Only the current level contributes `grants`, combat `modifiers` and [effects](roles.md). List the full set at each level, including level 0; levels do not stack with one another, but their bonuses stack with other base sources.

An award that raises the level records one `vip.levelUp` report and [fact](events.md#facts) for the final reached level, in the same write. Both carry `previousLevel`, `level` and the new total `points`. A count quest for reaching VIP N should filter with `where: { "level": { "min": N } }` so it also counts an award that skips past N. Extending the ladder recalculates bonuses without generating a player-action fact or report.

`GET /bases/:id/vip` shows the owner's current VIP status. `nextLevelPoints` is the total needed for the next level, or `null` at the maximum or without a ladder. `bonuses` contains only the current VIP level's bonuses, not other sources. `dailyClaimed` reflects the current game day.

`POST /bases/:id/vip/daily` claims the current level's reward and returns the settled base. An upgrade does not reset a claim, and missed days do not accumulate. A repeat the same game day returns `ALREADY_CLAIMED` (409); without a reward at the current level or without VIP, an unclaimed day returns `NO_VIP_DAILY_REWARD` (404).

A successful claim records a `vip.dailyClaimed` [fact](events.md#facts) with `level` and a report with `{ level, reward }`, where `reward` is what was actually credited to storage and inventory.
