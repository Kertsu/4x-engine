# Game days, weeks and months

Optional `time.json` sets when a new day and a new week start, for the whole game. Without the file, or for a setting it leaves out, these defaults apply:

```json
{ "dayStartsAtHourUtc": 0, "weekStartsOn": "monday" }
```

- `dayStartsAtHourUtc` is a whole hour from 0 to 23, in UTC.
- `weekStartsOn` is a lowercase weekday name. The week starts on that day, at the day's hour.
- A month starts on the 1st, at the day's hour.

Every period includes the moment it starts but not the moment it ends, which belongs to the next one. With `"dayStartsAtHourUtc": 4`, 03:59:59 on 1 March is still the last day of February, and 04:00:00 is the first of March.

Daily and weekly [quests](quests.md), [sign-in](sign-in.md), the [VIP daily reward](vip.md), [store limits that reset](store.md#limits-that-reset) and those of [real-money products](receipts.md#limits-that-reset), and the [daily limit](transfers.md#the-daily-limit) on what a base receives all start their new day at that moment. [Event](events.md) windows and schedules have times of their own.

`GET /time` returns the engine's clock and when the current day, week and month end, so a client can show countdowns without knowing these settings.

These settings can't change once a pack has been active: a server refuses to boot with others (`PACK_TIME_CHANGED`, see [what a patch may not change](versioning.md#the-start-of-the-day-stays)). With other times, a quest period players are in would no longer count, and its progress and unclaimed rewards would be lost. A reward already claimed could be claimed again, and a sign-in or VIP day could come twice or be skipped.

Before this file, quests had a `reset` in `quests.json` and VIP a `dayResetHourUtc` in `vip.json`. A pack that still has one of them doesn't boot.

## Servers whose clocks differ

Each server tells the day, week and month by its own clock. So around the start of one, a server whose clock is a little ahead is in the new period while one that is behind is still in the old one. What the server ahead did in the new period counts on the server behind as done in its own period, so the period that ends is never paid twice:

- A [sign-in](sign-in.md) or [VIP daily](vip.md) claim made on a later day counts as today's: the server behind refuses another one, shows it as claimed today, and keeps the streak as it is.
- Once a server has settled a base past the start of a [quest](quests.md) period, which delivers what the period that ended left unclaimed, every server counts, shows and claims that base's daily and weekly quests in the new period.
- A [store limit](store.md#limits-that-reset) counts in the new period the same way.
- So does the [daily limit](transfers.md#the-daily-limit) on what a base receives. A shipment that the server behind sends then starts with the new day.

The other way round nothing changes: what the server behind did in the period that ends doesn't stop the server ahead from paying the new one. A claim never moves a stored date back. The price is that a server whose clock is far ahead, a day or more, makes the others refuse what it already did until their own clock reaches that period, as store limits do. Keep the servers' clocks in step: a server whose clock is more than a few seconds from the database's [is left out](#a-clock-that-is-far-off).

An attack, a rally, a reinforcement, a transfer or a scout to another base starts at the server's time, or at the last save of either base, when a server ahead made that later. So it always arrives after what is saved, and every server lists it from the moment it is sent. A march or a rally to a spawn counts from the [last fight there](map-encounters-marches.md#at-the-spawn) in the same way, and a march to a node from [what last happened there](gathering.md#on-time). Recalled before a slower clock reaches its start, it is home at once.

The base that sends or recalls it is then saved up to that moment too, with all it produces and finishes until then and without the shields that end by then, and passes the moment on when others send to it. So a single save by a clock that is an hour or a day ahead can move many bases ahead, one after another, though none further than that clock, until the other servers' clocks have caught up.

### A clock that is far off

So a server compares its clock with the database's when it boots, and then every `PACK_ACTIVE_CHECK_SECONDS` (default 5). While they are more than `MAX_CLOCK_DIFFERENCE_SECONDS` apart (default 2.5, so that two servers are at most 5 seconds apart), it takes no requests (`503 CLOCK_WRONG`, and `GET /ready` fails) and does no background work, and it goes on by itself once its clock is right. One that boots with such a clock exits, and leaves the active pack as it was.

A clock that jumps while the server runs is noticed at the next check, so for up to that long the server still saves by it. When every server stops at once, it is the database's clock that is wrong. What to do then, and more, is in [getting started](../getting-started.md#wrong-clock).
