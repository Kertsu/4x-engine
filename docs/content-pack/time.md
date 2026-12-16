# Game days, weeks and months

Optional `time.json` sets when a new day and a new week start, for the whole game. Without the file, or for a setting it leaves out, these defaults apply:

```json
{ "dayStartsAtHourUtc": 0, "weekStartsOn": "monday" }
```

- `dayStartsAtHourUtc` is a whole hour from 0 to 23, in UTC.
- `weekStartsOn` is a lowercase weekday name. The week starts on that day, at the day's hour.
- A month starts on the 1st, at the day's hour.

Every period includes the moment it starts but not the moment it ends, which belongs to the next one. With `"dayStartsAtHourUtc": 4`, 03:59:59 on 1 March is still the last day of February, and 04:00:00 is the first of March.

Daily and weekly [quests](quests.md), [sign-in](sign-in.md), the [VIP daily reward](vip.md), [store limits that reset](store.md#limits-that-reset) and those of [real-money products](receipts.md#limits-that-reset) all start their new day at that moment. [Event](events.md) windows and schedules have times of their own.

`GET /time` returns the engine's clock and when the current day, week and month end, so a client can show countdowns without knowing these settings.

These settings can't change after launch. The engine doesn't check that yet. With other times, a quest period players are in would no longer count, and its progress and unclaimed rewards would be lost. A reward already claimed could be claimed again, and a sign-in or VIP day could come twice or be skipped.

Before this file, quests had a `reset` in `quests.json` and VIP a `dayResetHourUtc` in `vip.json`. A pack that still has one of them doesn't boot.
