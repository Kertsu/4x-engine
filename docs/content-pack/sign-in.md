# Sign-in streaks

Optional `signIn.json` defines a per-colony sign-in ladder. Without it, sign-in is disabled.

```json
{
    "days": [
        { "reward": { "resources": { "food": 50 } } },
        { "reward": { "items": { "food-crate": 1 } }, "vipPoints": 5 }
    ],
    "graceDays": 1,
    "afterLast": "cycle"
}
```

The `days` array is nonempty. Each entry can grant a resource/item `reward`, positive integer `vipPoints` (requires [`vip.json`](vip.md)), both, or neither. Reward ids must be declared in the pack.

`graceDays` is a nonnegative integer (default `0`). `afterLast` selects the final entry (`repeatLast`, default) or wraps back to the first entry (`cycle`).
