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
- `availableFrom` (optional) is the instant the quest starts, an ISO time with its zone, such as `"2026-03-01T00:00:00Z"` (see [not yet available](#not-yet-available)).

A count step can use `resource.transferred` to score the sender when a [transfer](transfers.md) lands, optionally filtering by `resourceId` or counting by the post-tax `amount`.

## Progress and claims

Steps have zero-based indexes and independent goals, so a patch [can only add steps at the end](versioning.md#lists-only-grow). Facts use the period containing their occurrence and count only if the quest's `requires` and `after` are satisfied then. Once the base has been settled into a later period, by a server whose clock is ahead, facts, claims and reads use that later period instead, also on a server that is behind ([servers whose clocks differ](time.md#servers-whose-clocks-differ)). A reach goal checks the base's current building and research levels when read or claimed, including levels reached before the quest unlocked.

An unlocked quest's reached steps can be claimed once each, in any order. An `after` gate opens permanently once all steps of the immediate predecessor have been manually claimed. The final claim's fact can score in the newly unlocked quest.

Daily and weekly periods include their start but not their end. On the next settle, the engine catches up on crossed resets in order. At each reset it credits any reached, unclaimed count steps and any unclaimed reach steps met while unlocked just before the boundary. Work finishing exactly at a reset belongs to the new period. An idle base can still meet reach goals in each elapsed period. A `none` quest never resets or auto-delivers.

Delivery files one `quest.rewarded` report per quest and expired period that paid a reward, dated at the boundary. Its payload is `{ questId, periodStart, steps, reward: { resources, items } }`; `steps` lists the zero-based indexes paid. Resources credit up to their [storage caps](README.md#resources); items credit in full. Delivery does not record a claim or award activity. Use a new quest id if changing the cadence or reordering existing steps.

Count points and claims are stored by base, quest id and period start in `quest_progress`. Count-step claims keep their target and exactly what was credited, including debt paid. The [prune pass](pruning.md#quest-periods) removes only expired periods the base has settled and saved.

A [retired](versioning.md#retiring-an-entry) quest counts only the facts that occurred before it was [retired](versioning.md#when-it-was-retired), by when they occurred, also when they are settled later: a training job that finished before the patch counts on the base's next read after it. `GET /bases/:id/quests` leaves it out, unless the base has a reached step of it that it hasn't claimed: then it is listed with `retired: true`, and the step can be claimed as before, and resets still deliver it. A reach step has nothing stored that says when it was reached, so it is judged by the base's levels now. In a quest that never resets it stays claimable, once: the cost is that a base that reaches it only after the patch can claim it too. That holds only for a quest that had started when it was retired: one whose `availableFrom` comes at or after the moment it was retired never counted anything, so its reach steps never count as reached either, as no fact would count for it. A quest that starts at the very instant it is retired is such a quest. In a quest that resets it no longer counts as reached, or every base would earn it again in every period: a base that met one before the patch and hadn't claimed it loses that reward. A quest that is both retired and [not yet available](#not-yet-available) stays out of the list, and a claim gets `QUEST_UNAVAILABLE` until its `availableFrom` and `STEP_NOT_REACHED` after it, since it never gained anything. A quest made live again counts the facts of the time it was retired that a base settles only after that, such as a training job that finished meanwhile on a base whose player was away; a base that settled them while the quest was retired doesn't get them back. To bring a quest back without that, give it a new id.

A [refund](receipts.md#refunds) subtracts its saved points in the current period, including permanent quests. A paid step that falls below its saved target is revoked and can be earned again; the server takes back the saved credit and records any resource shortfall as debt. Expired periods and legacy claims without a saved credit are left paid. If the store [reverses the refund](receipts.md#what-a-reversal-gives-back), the progress stays gone. Revocation does not undo historical `quest.claimed` facts or relock a successor already unlocked.

## Not yet available

A quest with `availableFrom` waits for that instant, so a pack can be deployed before a launch ([patch early, gate by time](versioning.md#patch-early-gate-by-time)). A time without a zone, or one that doesn't exist, stops the boot, as for [store offers](store.md). Until the instant, by the server's clock:

- `GET /bases/:id/quests` leaves it out, and claiming a step is refused with 409 `QUEST_UNAVAILABLE`, also for a reach step whose goal the base meets. A claim goes by the server's time after the base's lock, as the list does: on a server whose clock is behind, by the later time the base was [settled to](#progress-and-claims) if there is one. If those times straddle the start of the quest being claimed or an unlocked quest that would score this claim at the later time, the later time also records the new completion and its `quest.claimed` fact.
- It gains nothing. A count step counts only facts that occurred at the instant or later, by when they occurred, not when the server worked them out: a march that arrives a second before and is settled a minute after doesn't count. Everything that scores a quest is such a fact (actions, settles, sign-in rewards, receipts, claims of other quests), so this holds for all of them.
- A reset before the instant pays nothing. A daily quest that starts at noon runs from noon to the end of that day, which is its first period: the reset then pays what it reached since noon. One that starts exactly at a reset is first paid at the reset after.
- Other quests may already name it in `after`. They stay locked until it has started and all its steps are claimed.

A player who has the app open across the instant sees the quest at the next read of the list, with no progress; nothing is pushed. Clients get `quests.json` with `availableFrom` as the pack writes it, unless the pack keeps the file [server-only](versioning.md#serving-the-pack-to-clients), so an app can show the quest coming and read the list again at the instant.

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
