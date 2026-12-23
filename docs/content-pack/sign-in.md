# Sign-in streaks

Optional `signIn.json` defines a per-base sign-in ladder. Without it, sign-in is disabled.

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

The `days` array is nonempty. Each entry can grant a resource/item `reward`, positive integer `vipPoints` (requires [`vip.json`](vip.md)), both, or neither. Reward ids must be declared in the pack. A patch [can only add days at the end](versioning.md#lists-only-grow).

`graceDays` is a nonnegative integer (default `0`). `afterLast` selects the final entry (`repeatLast`, default) or wraps back to the first entry (`cycle`).

Players sign in explicitly once per game day. The day starts at the hour set in [`time.json`](time.md), midnight UTC by default. The first claim sets the streak to 1. Each later claim adds 1 if the number of fully missed game days is at most `graceDays`; otherwise it starts over at 1. Missed days grant nothing, and repeating or cycling rewards does not cap the streak. A claim that a server whose clock is ahead made on the next day already counts as today's on a server that is behind ([servers whose clocks differ](time.md#servers-whose-clocks-differ)).

Claiming credits resources subject to debt and storage limits, grants items in full, and applies VIP points immediately. Every claim records a `signIn.claimed` report and [fact](events.md#facts) with `{ streak }`, even if the ladder entry grants nothing.

`GET /bases/:id/sign-in` shows the active streak (0 before the first claim or after it expires), `claimedToday`, and `nextReward`. The preview is today's ladder entry before claiming and tomorrow's afterward. It shows configured amounts, before caps or debt. Without a ladder the status is `{ "streak": 0, "claimedToday": false, "nextReward": null }`.

`POST /bases/:id/sign-in` claims the current day's entry and returns the new `streak`, spendable `resources` credited, `debtPaid`, `items` credited and `vipPoints` awarded. No request body is needed. A duplicate claim returns 409 `ALREADY_SIGNED_IN`; no ladder returns 404 `SIGN_IN_DISABLED`. Both routes require base ownership.
