# Timed events

An event is a template in the pack (`events.json`) that scores **facts**, plus **windows** and **schedules** in the database that say when it runs. Nothing ticks: a window's state and a base's points are worked out when they are read or settled.

## Facts

During a settle the engine records generic facts at the moment they land (`occurredAt`), with the base's alliance at that moment and its [home world](worlds.md#home-world). Each kind declares typed attributes, and rules are checked against them when the server boots.

| Kind                   | Attributes                                                     | Recorded                                                                                                                                                                             |
| ---------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resource.gathered`    | `resourceId` (string), `amount` (number), `nodeLevel` (number) | When a gathering march comes home (its `returnsAt`), once per resource it brought. `amount` is what it gathered, before storage caps; `nodeLevel` is the node's `level` (default 1). |
| `resource.transferred` | `resourceId` (string), `amount` (number)                       | For the sender at [transfer](transfers.md) landing (`arrivesAt`), once per positive amount delivered after tax and before storage caps or debt.                                      |
| `building.upgraded`    | `buildingId` (string), `slot` (number), `level` (number)       | When a build finishes (its `endsAt`); `level` is the level its [slot](building-slots.md) reached. A rule without a `slot` filter counts an upgrade of any instance.                  |
| `unit.trained`         | `unitId` (string), `count` (number)                            | When a training job finishes, with the units it trained. Heals record nothing.                                                                                                       |
| `research.completed`   | `researchId` (string), `level` (number)                        | When research finishes; `level` is the level it reached.                                                                                                                             |
| `purchase.made`        | `offerId` (string), `currency` (string), `price` (number)      | When a base buys a [store](store.md) offer, at the moment of purchase; `currency` is the resource or item id it paid in.                                                             |
| `item.used`            | `itemId` (string), `count` (number)                            | When a player [uses an item](items.md), once per use with how many were used at once, whatever the effect. Items spent as a price or a cost record nothing.                          |
| `vip.levelUp`          | `previousLevel` (number), `level` (number), `points` (number)  | When a [VIP](vip.md) award moves the base to a higher level, once for the final reached level.                                                                                       |
| `vip.dailyClaimed`     | `level` (number)                                               | When a base claims its [VIP daily reward](vip.md).                                                                                                                                   |
| `signIn.claimed`       | `streak` (number)                                              | When a base claims a [sign-in day](sign-in.md), with the new streak length.                                                                                                          |
| `receipt.granted`      | `provider` (string), `productId` (string), `amounts` (map)     | When a verified [receipt](receipts.md) grants its reward; `amounts` is what reached the spendable balance.                                                                           |
| `receipt.voided`       | `productId` (string)                                           | Once when [maintenance reconciles a refunded grant](receipts.md#refunds).                                                                                                            |
| `spawn.defeated`       | `level` (number)                                               | When a march wins its fight at a spawn (its `arrivesAt`); `level` is the encounter level it set out against. A loss records nothing.                                                 |
| `attack.won`           | none                                                           | When a march beats another base's garrison, at its landing (`arrivesAt`). A loss, draw or `no-target` landing records nothing.                                                       |
| `base.renamed`         | `oldName` (string), `newName` (string)                         | When a player changes their [base name](profiles.md). Founding and operator resets do not score.                                                                                     |
| `alliance.tagChanged`  | `oldTag` (string), `newTag` (string)                           | When a member changes its [alliance tag](alliances.md#tags), for that member; `oldTag` is `""` for an alliance that had none. Renames and founding do not score.                     |
| `quest.claimed`        | `questId` (string), `step` (number), `activity` (number)       | When a player claims a [quest](quests.md) step. `step` is its zero-based index; automatic delivery records no claim.                                                                 |

Facts are also written to [analytics](analytics.md), once each, when the base that recorded them is saved, without the names and tags of `base.renamed` and `alliance.tagChanged`.

A fact counts when it lands, not when the march was sent or the job started, so a march sent (or a build started) before a window that finishes inside it scores there. A finished build or research counts toward `requires` for its own fact.

## Templates

```json
[
    {
        "id": "gather-sprint",
        "durationSeconds": 3600,
        "claimSeconds": 600,
        "requires": [{ "buildingId": "storehouse", "level": 1 }],
        "scopes": { "alliance": 2 },
        "rules": [
            {
                "on": "resource.gathered",
                "where": { "resourceId": "beta" },
                "points": { "per": "amount", "each": 10, "points": 1 }
            },
            {
                "on": "resource.gathered",
                "where": { "nodeLevel": { "min": 2 } },
                "points": 5,
                "scopes": { "alliance": 0 }
            }
        ],
        "tiers": [
            { "points": 10, "reward": { "resources": { "alpha": 50 } } },
            { "points": 25, "reward": { "items": { "speedup-1m": 2 } } }
        ],
        "allianceTiers": [{ "points": 500, "reward": { "items": { "speedup-1m": 5 } } }],
        "settleSeconds": 300,
        "rankRewards": {
            "personal": [
                { "from": 1, "to": 1, "reward": { "items": { "speedup-1m": 10 } } },
                { "from": 2, "to": 3, "reward": { "items": { "speedup-1m": 5 } } },
                { "from": 4, "to": 20, "reward": { "resources": { "alpha": 100 } } }
            ],
            "alliance": [{ "from": 1, "to": 1, "reward": { "items": { "speedup-1m": 3 } } }]
        }
    }
]
```

- `durationSeconds`: a window's default length.
- `claimSeconds` (default 0): how long after a window ends its tiers can still be claimed.
- `requires` (optional): a list of [requirements](README.md#requirements). A fact scores only if the base meets them at the fact's moment; settle applies completions in time order, so a build that finished earlier counts.
- `rules`: each is `{ on, where?, points }`. `on` is a fact kind. `where` keys are attributes, all ANDed; a value is a scalar (exact match), an array (one of) or `{ min?, max? }` (inclusive, numbers only). `points` is a number (flat per fact) or `{ per, each = 1, points }`, worth `floor(fact[per] / each) × points`, floored per fact with no carry to the next. Every matching rule adds.
- For `receipt.granted`, use `amounts.<resourceId>` as a numeric attribute in `where` or `per`. The resource id must exist in the pack. An absent credit is zero.
- `scopes` (optional, on the template or a rule): what points are multiplied by in each scope, `personal` (the base's own), `alliance` and `world` (see [Worlds](worlds.md#event-scope)). A rule's coefficient wins over the template's, which defaults to 1; the result is floored per rule and fact. `0` keeps a rule out of that scope.
- `tiers`: personal tiers, lowest first, with rising `points` thresholds. `reward` is `{ resources?, items? }`.
- `allianceTiers` (optional): the same, reached by the alliance's points (see [Alliance scope](#alliance-scope)).
- `settleSeconds` (default 0): how long after a window ends its rankings [freeze](#leaderboards-and-freezing).
- `rankRewards` (optional): [prizes](prizes.md) by rank within a [world](#leaderboards-and-freezing) once the rankings freeze, per scope (`personal`, `alliance`), as inclusive rank ranges `{ from, to, reward }` listed best rank first (see [Leaderboards and freezing](#leaderboards-and-freezing)).
- `prizeExpiresDays` (optional): a whole number of at least 1, how many days after the freeze its prizes can be claimed. Left out, they wait for good.

Boot fails for a negative coefficient, an unknown fact kind, a `where` key or `per` that isn't an attribute of it, a value of the wrong type, a `per` that isn't a number, unknown ids in `requires` or rewards, tier points (personal or alliance) that don't rise, or rank ranges that end before they start or don't rise without overlapping.

## Windows

A window is `{ id, templateId, startsAt, endsAt, createdAt, worldIds }`, scheduled by an operator through `/admin/event-windows` (see [Getting started](../getting-started.md)). It may not start in the past, and can be deleted only while upcoming. It must end by `9999-12-31T23:59:59.999Z`, the last time that can be saved, or gets 400 `INVALID_EVENT_WINDOW`; its claim period and its prizes end then at the latest. Windows may overlap; a fact scores in every window that contains it and is [for its base's world](#windows-for-some-worlds).

Its state is `upcoming` before `startsAt`, `active` until `endsAt`, `ended` until `endsAt + claimSeconds`, then `closed`. Freezing a window's rankings fixes the end of its claim period, so a pack that changes `claimSeconds` later neither reopens nor shortens it. A fact counts in windows with `startsAt ≤ occurredAt < endsAt`.

### Windows for some worlds

`worldIds` says which [worlds](worlds.md) a window is for: a list, or null (the default) for every world, also one that opens later. It is given when the window is created and never changes. An empty list or a world named twice gets 400 `INVALID_EVENT_WINDOW`, a world that doesn't exist 404 `UNKNOWN_WORLD`. A [schedule](#schedules) has `worldIds` too, and each of its windows is for those worlds.

Only bases whose [home world](worlds.md#home-world) a window is for take part. For all others it doesn't exist: their facts score nothing in it in any scope, `GET /events?worldId=` of their world and `GET /bases/:id/events` leave it out, and a claim answers 404 `UNKNOWN_EVENT`. It ranks and [freezes](#when-rankings-freeze) only its own worlds, also against each other. The `personal` or `alliance` leaderboard of a world it isn't for is 404 `UNKNOWN_EVENT` too, not an empty list, which would say that nobody there has scored yet. A settle reads only the open windows for its base's home world, so those of other worlds cost it nothing.

**Beside a server from before `worldIds`,** or after going back to one, such a window runs for every world: that server lists it to everyone, lets every base score and claim in it, and ranks and pays every world when it freezes it. So give windows and schedules `worldIds` only once every server runs a version that knows them; a server that doesn't answers the create route without `worldIds`, and has made the window for every world. Before going back, delete the upcoming windows with `worldIds`, stop such schedules (delete those that haven't started), and wait until their last windows have frozen. Even then a base of another world that has been away since such a window ran scores in it when it settles on the older version, and gets its tiers. What a base of another world got from the older server stays with it, but newer servers pay nothing more for the points it has there, and leave them out of the rankings they freeze.

## Rules frozen per window

A patch to a template doesn't change a window that is running: the window keeps the template's rules as they were when it started to count, and the next window gets the new ones. What a window keeps is its **definition**: `requires`, `scopes`, `rules`, `tiers`, `allianceTiers`, `rankRewards` and `prizeExpiresDays`. Scoring, tier claims, the tiers the event lists show, the delivery after the claim period, the rank prizes of the [freeze](#leaderboards-and-freezing) and when they expire all go by it.

- A window takes its definition from the pack once, when a base first saves points or a paid tier in it, or when its rankings freeze if nobody did. This is the same for one-off and scheduled windows, and for any other window worked out from its times, such as a world calendar's.
- Until then it follows the pack, so a fix deployed before a window starts, or before anyone scores in it, applies to it.
- Two servers with different packs that score a window's first point at the same moment get the same definition: the second waits for the first, then does its work again by the definition the first saved.
- A window that already ran when snapshots came in has none, and follows the pack until it next scores or freezes.
- Its times follow the pack, as before: `durationSeconds` (see [Schedules](#schedules) for a window with points), `claimSeconds` until the rankings freeze, and `settleSeconds`. So does whether the window runs at all: a window whose template has left the pack is treated as [before](#leaderboards-and-freezing).

Definitions are stored once each, by the hash of their JSON (`event_definitions`), the same however its keys are ordered, and each window names its own (`event_window_definitions`). Neither row ever changes, and no definition is deleted while a window names it. An operator can't change a window's definition: a fix applies to the next window.

## Retired templates

A [retired](versioning.md#retiring-an-entry) template starts no new windows: creating a window or a schedule with it, also as a slot's option, and choosing it for a selective slot, answer 409 `RETIRED`.

Whether one of its windows runs goes by [when it was retired](versioning.md#when-it-was-retired): a window, one-off or a schedule's, that started before that moment runs to its end, ranks, freezes and pays its tiers and prizes as before, also for facts that occurred before the patch and are settled after it, and also when no base had saved points in it yet. One that starts at or after that moment never opens and, as long as the template stays retired, does nothing at all: no base scores in it, the event lists leave it out, it is never frozen, so it gets no result, no [definition](#rules-frozen-per-window) and no rankings, its tiers can't be claimed and are never delivered, and its leaderboard answers `404 UNKNOWN_EVENT`, as for a window that doesn't exist. That holds also for points a server with the older pack saved in it during a [rolling deploy](versioning.md#recreate-or-rolling), before it noticed the patch: they pay nothing. Such a server may have saved a definition for the window; it stays unused.

Making the template live again brings such windows back, for the bases that settle only after that: a base whose player was away scores the facts it hadn't settled in one, and once the window freezes it ranks there and gets its prizes and tiers. Bases that settled while the template was retired scored nothing there and get nothing back; nobody loses anything. Points an old server saved in one, already marked delivered without pay, count in its ranking and can win its rank prize, but never its tiers. To bring a template back without that, give it a new id. A window that runs on keeps its [frozen definition](#rules-frozen-per-window), so retiring changes none of its rules. `GET /events` and `GET /bases/:id/events` show it with `retired: true`.

## Schedules

A schedule repeats windows without storing them: `{ id, templateId, anchorAt, periodSeconds, slots, untilAt, createdAt, worldIds }`, created through `/admin/event-schedules`. From `anchorAt`, every `periodSeconds`, each slot `{ offsetSeconds, templateId?, durationSeconds? }` makes one window starting `offsetSeconds` into the period, running the slot's template (default: the schedule's) for its duration (default: the template's). Windows starting at or after `untilAt` (when set) are not made, nor any after the year 9999, whose end is also the latest a window ends. A window's id is `<scheduleId>:<startsAt ISO>`, and it behaves like a one-off window in every other way.

Nothing is generated ahead of time: a settle adds the windows that end after the base's last settle and start by now, and the event lists compute the rest. A schedule may not start in the past; slot offsets lie within the period and differ from each other. It can be deleted only before `anchorAt`; after that, stopping it sets `untilAt` to now, so windows already started still run.

A window's end is computed from its slot or template until a base saves points in it, and its end with them. What a new pack with another `durationSeconds` does to a window that has points depends on the direction:

- **Longer:** nothing. Every base goes by the saved end.
- **Shorter:** bases with points in it still score, claim and are paid by the saved end. A base without points no longer finds the window once it was settled after the new, earlier end, so what it does from then on scores nothing there. The event lists leave the window out for everyone once the pack's longest claim period has passed since the new end.

An event calendar of themed 1-hour windows, in an 8-slot pattern that repeats every 8 hours and differs per weekday, is one schedule per weekday: `anchorAt` that weekday at 00:00, `periodSeconds` 604800 (a week), and 24 slots at offsets 0, 3600, … 82800, whose `templateId`s repeat the day's 8 themes three times:

```json
{
    "templateId": "gathering",
    "anchorAt": "2027-01-04T00:00:00Z",
    "periodSeconds": 604800,
    "slots": [
        { "offsetSeconds": 0, "templateId": "gathering" },
        { "offsetSeconds": 3600, "templateId": "building" },
        { "offsetSeconds": 7200, "templateId": "training" }
    ]
}
```

(and so on to offset 82800). Themes are templates scoring the fact kinds above.

## Selective slots

A slot can let an operator pick its template per window from a fixed set: it lists `options` (template ids) and optionally `cutoffSeconds` (default 0). Each of its windows runs the template last chosen before its cutoff, `cutoffSeconds` before the window starts; with no choice made yet, it runs the slot's default, its `templateId` (else the schedule's), which must be one of the options.

```json
{
    "templateId": "gathering",
    "anchorAt": "2027-01-04T00:00:00Z",
    "periodSeconds": 86400,
    "slots": [
        {
            "offsetSeconds": 46800,
            "options": ["gathering", "building", "training"],
            "cutoffSeconds": 46800
        }
    ]
}
```

Here a daily window at 13:00 runs whichever theme was chosen before 00:00 UTC that day, and gathering until anything is.

- The operator chooses, one choice per slot of a schedule (not per alliance or base), through `PUT /admin/event-schedules/:id/slots/:offsetSeconds/choice` (see [Getting started](../getting-started.md)). Every choice is kept with the time it was made.
- A choice applies to every window whose cutoff comes after it, so later windows inherit it until another choice replaces it.
- Once a window's cutoff has passed, a new choice no longer changes it: its template is frozen.
- Choices are never applied ahead: a window's template is worked out from the stored choices whenever the window is read, and its length is the chosen template's (or the slot's `durationSeconds`).

Boot is not involved: a schedule is rejected when created if a slot's options are empty, repeat, name an unknown template or leave out its default, or if a slot without options has a cutoff.

## Points, claims and delivery

A base's points per window are counters (`event_progress`), added to when a settle records a fact, because pruning later deletes the arrival rows the facts came from. A base claims a reached tier while the window is `active` or `ended`; each tier at most once (`event_claims`). Resources are credited up to their [storage caps](README.md#resources), as gathering does.

At `endsAt + claimSeconds`, the base's next settle credits every reached tier it hasn't claimed, at once, and files one `event.rewarded` report (id `event:<windowId>`, dated then) with payload `{ eventId, templateId, points, tiers, reward: { resources, items } }`. This happens once; a base with nothing left to deliver gets no report.

Tier payments, manual or delivered, keep the point target and the exact reward credit (including debt paid). An alliance payment also keeps the alliance that qualified for it.

A refund retracts the receipt's saved personal, alliance and world points in windows that aren't frozen, even after delivery. It recovers tiers that fall below their saved targets, including copies paid to former alliance members. A revoked tier can be earned again while claims are open. Old claims without a credit snapshot stay paid; the engine does not guess from today's pack. A point reduction retains the last recorded increase time for any remaining points.

A base loads, with its state, the windows that can still change for it: those for its home world that end after its last settle, and those it has points in that are not delivered yet. Scheduled windows it has points in come from its own rows. How many events have finished makes no difference to what a settle reads: it finds its own undelivered rows, the windows still open and its alliances' totals by index, each by the time from which it can still matter.

## Alliance scope

A fact of a base in an alliance also scores, with the `alliance` coefficients, for the alliance recorded on the fact (the base's alliance when it landed). The base keeps what it gave each alliance (`event_alliance_points`, with the window's end), so points stay with the old alliance after a transfer, and the new one starts from what the base scores after joining. An alliance's points in a window are the sum over every base that gave it any.

Alliance tiers are per member, like interval rewards: each base in the alliance claims its own copy of a reached tier (`scope: "alliance"` on the claim), by the points of its alliance at the moment it claims (`NOT_IN_ALLIANCE` outside one). A base claims each alliance tier at most once per window, even across alliances. At `endsAt + claimSeconds`, the base's next settle delivers the reached, unclaimed alliance tiers of its alliance at that moment alongside its personal ones, in the same `event.rewarded` report (`allianceId`, `alliancePoints`, `allianceTiers` in the payload). A member with no points of its own gets them too: its settle looks up the windows its alliances scored in.

Alliance points are counted when each member settles, so a total includes only what members have settled so far: other members' facts that landed but aren't settled yet are missing from it. Totals shown, claimed against and delivered are therefore provisional until the window's rankings freeze (below), which forces those settles first. From then on, an alliance's points shown, claimed against and delivered are its frozen total in that ranking (0 for an alliance it leaves out), whatever is saved later. A claim period that ends before the freeze still delivers by the provisional totals.

## Leaderboards and freezing

Each [world](worlds.md) has rankings of its own in a window: its bases are ranked among themselves (`personal`), and so are its alliances (`alliance`), so every world has a first place, and rank rewards for it. A base counts in its [home world](worlds.md#home-world), an alliance in the one all its members are from. Only the `world` scope compares the worlds with each other.

`GET /events/:eventId/leaderboard?scope=personal|alliance&worldId=` lists one world's bases or alliances by their points in the window, most first, and `?scope=world` the worlds. The first two need a `worldId` (400 without one), of any world the window is for, whether the player has a base there or not; one that doesn't exist is 404 `UNKNOWN_WORLD`, and one the window [isn't for](#windows-for-some-worlds) 404 `UNKNOWN_EVENT`. `world` ignores it. Ties go to whoever reached its points first: a base at its last fact that scored, an alliance or world at the latest such fact of its bases (each progress row keeps it as `reachedAt`). Points saved before that time was kept rank after those with one, and a tie in time too goes to the lower id, the same for every reader. Standings without points are left out.

Until its rankings freeze, a window's ranking is live and provisional (`final: false`): it counts what bases have saved, so a member whose march landed but who hasn't settled since is missing from it. Reading a leaderboard, a [match or a season](worlds.md#matches) freezes nothing, also past the due time.

A live ranking is worked out anew from all points of its world, or of all the window's worlds, on every read. So a leaderboard is a [heavy read](power.md#what-a-page-costs), which may wait for its turn before it gets `503 SERVER_BUSY`; a frozen one is fast, but waits in the same line.

Set a nonzero `settleSeconds` for spending leaderboards (for example, `172800` for 48 hours). This gives provider voids time to arrive before rankings and prizes freeze. Frozen rankings and their prizes are never adjusted for a refund. Only the receipt's recorded contributions can be removed; later `purchase.made` facts from spending a shared balance are not attributable to a receipt.

### When rankings freeze

Every server looks every `EVENT_FREEZE_POLL_SECONDS` (default 5) for windows that are due, and freezes each once, whoever reads it, with or without rank rewards, scheduled windows included. `POST /maintenance/prune` and the maintenance timer run the same code. A window is due at `endsAt + settleSeconds` by the servers' clocks, and freezes once the ordinary transaction limit (`DATABASE_TRANSACTION_TIMEOUT_SECONDS`) and 5 seconds more (`MAX_CLOCK_DIFFERENCE_MS`) have passed too: by then no request still running, on a server whose clock is a little behind, can save points in it. No window is skipped, however long the servers were down:

- The engine keeps how far it has frozen (`event_freeze_cursor`), and each pass freezes every window that ended since, oldest first. A pass writes the cursor only once it has moved a minute, so idle passes write about once a minute.
- A server whose pack lacks a window's template can't freeze it, and moves the cursor past it all the same. In the transaction that moves the cursor it records in `event_passed_windows` what it passed without a result: a one-off window by its end, and a schedule from where the cursor stood, or from the start of its first such window if that began earlier, since without the template the length of its windows, and so their ends, are unknown: the pack the template comes back in may end it before the cursor. It records a schedule only while one of its windows that runs a missing template and starts by the new cursor has no result, so a schedule stopped, or a template no longer chosen, whose windows were all frozen leaves nothing. It finds that out by reading each such window's result about once per server.
- Once a minute (`UNFROZEN_SWEEP_MS`), and on every maintenance pass, a server also looks for every window that bases have points in, or that a [match](worlds.md#matches) counts, and that has no result yet, whatever its end. That finds the windows the cursor has passed: one a new pack shortened (it freezes by the end its points were saved with), one whose template was missing, and one passed by a server whose clock ran ahead. It also looks at the windows of each record in `event_passed_windows` whose template its pack has, with or without points, and freezes those that are due. A record shrinks to the windows still waiting and goes once none is left, also when the window, or every window of the schedule, has a result already. A server that passes more of them meanwhile adds to the record, and what it added stays. Such a window is frozen at most a minute later than it would have been. The search reads one index entry per window with points: about 40 ms for 5,000 windows and 200,000 rows of points.

1. **Settle.** Every base of the window's worlds last settled before `endsAt` with a march out, a queue job started before then, or an [arrival](../arrivals.md#catch-up) due before then that lists it and is still to be processed, is settled and saved, which catches it up first, each in a transaction of its own, as its player's next request would, so every fact that landed in the window is counted, also for a player who is away. A base that fails doesn't stop the others: the window waits for the next pass. A base that still fails 10 minutes (`SETTLE_PATIENCE_SECONDS`) after its first failure, counted the same on every server and across restarts (`event_settle_failures`), is logged as an error, and the window freezes with the points it has saved. _(The 10 minutes may be revisited.)_ Other windows don't wait for it, unless the base may score in them too.
2. **Reconcile.** For a window whose template scores `receipt.granted`, [refunds are reconciled](receipts.md#refunds) first; the window waits for a later pass until every store was [read through the time it was due](receipts.md#when-a-ranking-may-freeze), so one that fails or is slow holds it up only if it wasn't read far enough before. A provider that [can't ask its store](receipts.md#refunds) is skipped, so the window doesn't wait for it and freezes without its refunds. A refund of points in the window that waits for an [arrival](../arrivals.md#catch-up) of its base makes the window wait too, however long that takes.
3. **Freeze.** One transaction, which locks no base, saves the window in `event_results`, the rankings of every world it is for in `event_rankings` (one row per scope, world and rank), and one [prize](prizes.md) per winner, so no world's ranking is final before another's. A world without points in the window has no rows, and an empty final leaderboard. It holds the window's lock, which a refund of points in the window takes too, so a refund comes wholly before the freeze or after it. The result's primary key lets exactly one freeze save it, even from several servers at once. That row is never deleted, so no window is frozen twice.

In every world, each base whose rank falls in a `rankRewards.personal` range, and each member at `endsAt` of an alliance whose rank falls in a `rankRewards.alliance` range, wins one `event.ranked` prize for the window, with both rewards together. Its `details` are `{ eventId, templateId, rank, points, allianceId, allianceRank, alliancePoints }` (`rank` and `allianceRank` are null for the scope that earned nothing). The reward is copied then, so a later pack change, retired content or a deleted ranking doesn't change a prize already won. Nothing is credited until its player [claims it](prizes.md#seeing-and-claiming). Prizes expire `prizeExpiresDays` after the freeze, or never. Membership at `endsAt` is read from the stints kept, and [cleanup](pruning.md) keeps a former member's stints until every window they matter to is frozen.

After that the leaderboard returns the frozen ranking (`final: true`, `finalizedAt`). A window frozen by a version that ranked all worlds together keeps the ranks it had then, by which its prizes were won: each world's list shows its own entries with those ranks, so with several worlds some are missing in between. A window whose template has left the pack isn't frozen until the template is back, so a pack mistake put right later costs nobody the points they had saved in it. Work settled meanwhile by a server without the template doesn't count for it, though: a base that such a server settles, for its player or to freeze another window, saves no points in a window whose template that server lacks, and they aren't added once the template is back. Meanwhile other windows freeze, cleanup keeps its points, and the server logs a warning once (for a window with points). While it has points, or is in `event_passed_windows`, cleanup also keeps the [stints](pruning.md#events) of every alliance that ended after its end, or for a schedule after where its record starts: the freeze pays the members at the end of any alliance that ranks, also one whose first points come from a member's work settled at the freeze. A [season](worlds.md#leagues-and-seasons) that counts it can't close until then.

A template that never comes back keeps its windows waiting for good, and with them those stints: from the end of the earliest such window (or the start of its schedule's record), cleanup deletes no stint of any alliance, so `alliance_memberships` keeps every stint that ends from then on, and `memberships` in the maintenance answer stays 0. An operator sees the warning `an event ranking waits for its template to be back in the pack`, with `windowId` and `templateId`, once per window and server, and a [season](worlds.md#leagues-and-seasons) that counts the window answers 409 on close. A schedule that goes on running a missing template does the same from where the cursor stood when it first passed one of those windows, also when nobody scores in them, since its windows can't end without a freeze. The way out is to put the template back, in a pack with a new version: the next sweep freezes the windows and makes their prizes, and the next maintenance pass deletes the stints they held. The engine has no way to drop such a window without its ranking. To retire a template, stop or cancel what runs it, let its windows freeze, and only then leave it out of the pack.

### Pages

The leaderboard comes in pages of 50 entries. `next` is the cursor of the following page, to be sent back as `after`, or null on the last page. Every page also has `me`: the entry of the caller's base named by `baseId` (an account has a base in each world it plays), or of its alliance now or its home world, wherever it ranks. It is null without `baseId`, without an alliance or without points, and in the list of a `worldId` that isn't that base's home world.

The order has no ties (see above), and the cursor names a place in it, not a rank. So a client that follows `next` gets every entry whose points stay the same exactly once, also when others score or the window freezes between two pages. An entry that scores in between can move to a page the client already has, and is then missed until the client reads from the start again. Ranks, and `me`, are those at each read.

### History

A leaderboard can be read for `EVENT_HISTORY_DAYS` (default 30) after its window is due to freeze, at `endsAt + settleSeconds`. From then on it is 404 `UNKNOWN_EVENT`, as for a window that never existed; the window still freezes, and its winners still get their prizes. Maintenance then [deletes](pruning.md#events) the personal and world rankings. A longer history set afterwards doesn't bring back a leaderboard whose rankings cleanup has started to delete.

The history limits only what can be read. A player who returns later is still paid: their own points and claims stay until they have been, and so do the alliance totals. [Matches and seasons](worlds.md#matches) keep their standings, because the worlds' totals of their windows stay too.
