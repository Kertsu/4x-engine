# Pruning

Shared state is replayed from append-only rows, so without pruning every march ever sent stays in the database and busy targets get slower to read. Pruning deletes rows no reader can need again, and changes no result. `POST /maintenance/prune` and the `PRUNE_INTERVAL_MINUTES` timer run the same pass: [reconcile receipt voids](receipts.md#refunds), [freeze the event rankings that are due](events.md#when-rankings-freeze), as the freeze loop does, carry out the [account deletions](#account-deletions) that are due, then prune. A store whose refunds [can't be read](receipts.md#refunds) stops none of the rest; the next pass asks it again. Runs from several servers at once are safe.

A row is kept for a margin (`PRUNE_MARGIN_HOURS`, default 24) past the point it is no longer needed. Every request takes a shared lock. Each prune step (one target on one world's map, or the attack rows) takes it exclusively so it cannot remove a row a request is about to replay. New requests queue behind a step that waits for that lock, so after about a second it gives up and the pass goes on with the next step. `skippedSteps` in the result counts the steps that gave up; their rows stay for the next pass. A base with an [arrival](../arrivals.md#catch-up) that can't be processed now is left out of the step that reads it, for the next pass, and named in `pendingBases`; the step goes on for the other bases, and a prune step that read it keeps its rows. A server that stops ends the pass after the step in progress, and the next pass does the rest. Each receipt recovery takes that lock too, to avoid racing a grant, and the lock of each window it takes points from, which a freeze takes too; provider polling happens outside the lock.

A row can go only when two things hold. No march without a saved result still replays it: each target's cut is at or before the earliest arrival of any saved march on it with `result` null (`pendingSince`), and before `now - margin`. A target is a spawn or node on one [world's map](worlds.md#maps): each world's rows of a spawn or node are cut by that world's arrivals and marches alone, so a world prunes exactly as it would on its own, and one world's arrivals never cut another's. A pass visits only the spawns and nodes of the pack that have rows, on each map that has them. A player who stops logging in would otherwise hold that cut back forever, so each prune first settles and saves every base still waiting on something older than the margin (a march without a result, or a rally on it without one), exactly as that player's next request would: the results are the same, only saved sooner. A base settle adds only its own marches that had no result when it was loaded, so an older own march never comes back into a pruned replay. And the replay from the rows that are left gives every remaining row the same result:

- **Base attacks.** The row of a march's attack isn't pruned: it goes when the attack [lands](attacking-bases.md#when-it-lands), which saves every side, or when the march is called back or its landing ended. A landing that waits, however long, keeps it. A rally's row is read by the defender until it stores the result (`incoming` loads only rows without one), and by the participants' settles until their marches have a result (`attackResult`); see [Rallies](#rallies).
- **Spawns.** A spawn's state depends on earlier arrivals only back to the last moment it was up. `spawnPruneBefore` returns the latest arrival time up to the limit at which the spawn was up just before its first arrival then (`SpawnState.restartAt`); rows before it go. A replay from there starts with the spawn up, as the full one does.
- **Nodes.** A node's state depends on earlier arrivals only back to the last moment it was full and nobody held it: a march that left took what it carried, and an emptied node that has refilled is full again. `nodePruneBefore` returns the latest arrival time up to the limit at which the node was like that just before its first arrival then (`NodeState.restartAt`); rows before it go. Every march that fought a holder or held the node after the cut has its row kept, so each `march.attacked` report is replayed as before. The only change to a row, `recalled_at`, is made to a march on the node, which has no result, so its row is never cut. Replays ask who was allied only at the node arrivals they hold and at rallies landing whose result isn't stored yet, and an [arrival](../arrivals.md) on the list, such as an [attack](attacking-bases.md#when-it-lands) or [reinforcements](reinforcements.md#arriving) that reach their host, asks it for its own time, however late it is processed. So an alliance stint that ended before the earliest of those (and before `now - margin`, and before `now - allianceCooldownSeconds`, so a cooldown never loses the stint it runs from, and before the freeze cursor, as every window before it is frozen, and before the end of every window the cursor has passed that has points but no result yet, such as one waiting for its template, and before the start of every record of windows the cursor passed without their template (`event_passed_windows`, see [when rankings freeze](events.md#when-rankings-freeze)), points or not, since a window's prizes go to the members at its end of whichever alliances rank, in every alliance) is deleted too, once its base has settled past its end: until then the base's own settle still reads it, to record the alliance on each [event fact](events.md#facts) and to deliver that alliance's tiers. Membership is replayed the same from what is left.

## Rallies

A spawn rally and its join rows are removed with its one spawn arrival, including cancelled rallies. Every participant's unresolved march holds the spawn cut at or before that arrival, even when the leader has already saved their own result. A cancelled or dropped march still waiting on its return is safe once its own result and return time are saved. Retained rallies can still ask who was a member at launch, so the oldest retained `launchAt` also limits the alliance history cut.

A base rally and its joins are removed with its single attack row. That row stays past the arrival margin until the defender and every deployment (leader and joins) have saved a result, or no longer keep their march. Cancellation is saved as a recalled result on the attack row at its scheduled arrival without a defender report. As with spawn rallies, a recalled or dropped deployment no longer needs the shared rows after saving its turn and return time.

## Reinforcements

A [reinforcement](reinforcements.md) stays while travelling, waiting for its arrival to be processed, or stationed, however old it is, and carries its fights at the host. After recall or a wipe-out it goes only once the sender has saved its return, the host has saved past its end (a replay of the host before then still needs it), and `returnsAt` is older than the margin. If needed, the pass settles and saves the sender and the host first, just as it would for an unresolved march.

## Quest periods

The same pass prunes expired [quest progress](quests.md) once the period end is beyond the margin and the base has saved a settle at or past that reset. A base that hasn't saved its settlement still needs that period's progress and claims to deliver the right rewards. Permanent quests are never pruned.

## Transfers

Nothing to prune: a [transfer](transfers.md#landing) that lands, or goes back to its sender, is deleted in the transaction that saves the result, and no settle reads it again.

## Scouting

A [scout](scouting.md) goes once its return is older than the margin and its landing isn't on the [list of arrivals](../arrivals.md) any more: one that is processed late still needs the row. It leaves the list when it lands, when it is called back and when its landing is ended.

## Events

Nothing of an [event window](events.md#leaderboards-and-freezing) is deleted before its rankings are frozen, and the pass freezes the windows that are due first. Then:

- **What a base did in it** (`event_progress`, with its points and claims) goes once the claim period ended more than the margin ago and that base has received what it was owed: its tiers are marked delivered, and it was saved at or past the end of the claim period. Both are read from what is stored, however long ago the event was. A base whose player is away keeps its rows until a settle after they return has paid them.
- **Personal and world rankings** go once the [history](events.md#history) (`EVENT_HISTORY_DAYS`) ended. A short step that runs alone first closes the window's leaderboards for good, so no read is part-way through them; the rows then go beside requests. The worlds' totals of a window that a [match](worlds.md#matches) counts stay, as its standings are worked out from them on every read.
- **Alliance totals** stay forever, a few small rows per window: they pay a member who returns years later, also one without points. So does the row that says the window was frozen.
- **Definitions** stay forever too: each window's row in `event_window_definitions`, one per window that scored, was paid or froze (an empty scheduled window included), and the [definitions](events.md#rules-frozen-per-window) they name in `event_definitions`, one per distinct definition.

Both deletes work in batches of 1,000 rows, each in a transaction of its own. The pass returns `eventProgress` (one per base and window) and `eventRankings` (ranks).

Who is owed what after a window ends, and what it is paid from:

| Owed                               | Paid from                                               | Kept until                                                                                        |
| ---------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Personal tiers                     | The base's progress and claims                          | Delivered, and settled past the claims                                                            |
| Alliance tiers, window not frozen  | Every member's `event_alliance_points`                  | The window is frozen                                                                              |
| Alliance tiers, window frozen      | The alliance's frozen total, and the base's own stints  | Forever; stints until settled past them                                                           |
| Rank rewards                       | [Prizes](prizes.md), made when the rankings freeze      | Claimed, or expired, and the margin                                                               |
| A freeze's alliance members at end | Every stint that ended after the end, in every alliance | The window is frozen; [for good](events.md#when-rankings-freeze) if its template never comes back |
| A refund's retraction              | Progress, claims and points of windows not frozen       | The window is frozen                                                                              |

## Reports

The pass deletes the [reports](map-encounters-marches.md#report-inbox) an inbox no longer shows: those past its newest 50 (`KEPT_REPORTS`), whatever their age, so the margin doesn't apply. No replay reads a report, so this step doesn't take the lock exclusively and never gives up. It first counts what each inbox hides, then deletes up to 1,000 reports at a time, each batch in a transaction of its own; inboxes that hide a few share a batch. So whoever waits for one of these reports waits for one batch at most. The step leaves a report that a reader or a join holds for the next pass. An inbox never gets shorter (a report that is [replaced](map-encounters-marches.md#report-inbox) goes in the transaction that adds the next one, dated no earlier), so a deleted report that was filed again would stay hidden, and the next pass would delete it. Without maintenance, hidden reports stay in the database.

## Action keys

The pass deletes the [keys of actions](../getting-started.md#sending-a-request-twice) older than 24 hours (`ACTION_KEY_LIFETIME_MS`) by the server's clock, so the margin doesn't apply. `actionKeys` in the result counts them. No replay reads a key, so this step doesn't take the lock exclusively and never gives up. It deletes up to 1,000 keys at a time, each batch in a transaction of its own, and leaves a key that is locked for the next pass. Until a key is deleted, a repeat still gets the first result. Without maintenance, keys stay in the database.

## Prizes

The pass deletes a [prize](prizes.md) once it was claimed, or expired, more than the margin ago. `prizes` in the result counts them. A prize without an expiry that nobody claimed stays for good. A claim only reads prizes it can still credit, so this step doesn't take the lock exclusively and never gives up. It deletes up to 1,000 at a time, each batch in a transaction of its own.

## Alliance invites

The pass deletes an [invite to join an alliance](alliances.md#invites) once it expired more than the margin ago. `allianceInvites` in the result counts them. An expired invite counts for nothing and is in no list, so this step doesn't take the lock exclusively and never gives up. It deletes up to 1,000 at a time, each batch in a transaction of its own, and leaves one that an action is changing, such as a new invite in its place, for the next pass. Without maintenance, expired invites stay in the database until the base joins an alliance or is invited again, or the alliance disbands.

## Live tickets

The pass deletes a [ticket for the live socket](../live-updates.md#connecting) once it expired, unused, more than the margin ago; a used one is gone already. `liveTickets` in the result counts them. A ticket works for 30 seconds at most, and a connect takes only one that still works, so this step doesn't take the lock exclusively and never gives up. It deletes up to 1,000 at a time, each batch in a transaction of its own. Without maintenance, every unused ticket stays in the database, and still works for nobody.

## Product reservations

The pass deletes a [product reservation](receipts.md#reservations) once it has expired and was last reserved more than 7 days and the margin ago. A base can hold several of one product, one per period of a [limit that resets](receipts.md#limits-that-reset); each goes on its own times. A receipt uses a reservation up to 7 days old by the server's clock, so no receipt can use it then; the margin covers servers whose clocks differ. `productReservations` in the result counts them. A reservation decides nothing a replay reads, so this step doesn't take the lock exclusively and never gives up. It deletes up to 1,000 at a time, each batch in a transaction of its own, and leaves one that a reserve or a receipt holds for the next pass. Without maintenance, old reservations stay in the database, and a receipt still won't use one older than 7 days.

## Sessions

The pass deletes a [session](accounts.md), revoked or not, once it was last refreshed more than `REFRESH_TOKEN_TTL_DAYS` and the margin ago, with the refresh tokens it spent. A refresh with it would fail as expired by then, and its access tokens ran out long before. Until then a revoked session stays, so that its devices still learn why it ended. It also deletes a spent refresh token once it was issued more than `REFRESH_TOKEN_TTL_DAYS` and the margin ago: it would have expired by then, so sending it again ends nothing any more. The margin covers servers whose clocks differ. `sessions` and `spentRefreshTokens` in the result count them. No replay reads a session, so these steps don't take the lock exclusively and never give up. They delete up to 1,000 rows at a time, each batch in a transaction of its own, and leave a session that a refresh holds for the next pass. Without maintenance, every session ever started stays, and every refresh adds a spent token that stays.

## Account deletions

Before it prunes, the pass carries out every [account deletion](accounts.md#when-it-is-carried-out) that is due, earliest first, one account at a time, each in a transaction of its own that holds that account's alliances, bases, row, sessions and direct threads while it runs, and nothing of the others. A deletion uses the ordinary work lock, as a player's action does, so it doesn't stop requests. It has the long limits of maintenance, since it takes longer the more its bases wrote in chat: about 11 seconds for 500,000 messages. Meanwhile a change of its bases' alliances, such as a join or a kick, waits or gets `503 SERVER_BUSY`, and so does a save of the few other bases it locks: a new leader, and those with a reinforcement or a rally in common. The other background work of that server waits until the deletion is over. A [refund](receipts.md#refunds) on another server waits for it only as long as for any lock, 5 seconds by default, and leaves the rest to the next pass; new requests wait behind it for that time. One that fails is counted in `failedAccountDeletions` and stays due: the next pass tries it again, from the start. A deletion settles and saves the account's bases, so it first processes the [arrivals](../arrivals.md#catch-up) of those bases that are due; one that can't be processed now fails it, and its base is named in `pendingBases`. Those of [reinforcements](reinforcements.md#arriving) go off the list instead, as when a base leaves its alliance. `deletedAccounts` counts the deletions carried out. A server that stops ends the pass after the account in progress. The deletion leaves recalled reinforcements and its sessions' rows behind for the steps below, like any other change.

## Ended arrivals

The pass deletes an [arrival that was ended safely](../arrivals.md#failures) instead of applied, after failing too often or by an operator, 30 days after it ended (`ENDED_ARRIVAL_DAYS`) by the server's clock; the margin doesn't apply. `endedArrivals` in the result counts them. Only operators read them, so this step doesn't take the lock exclusively and never gives up. Arrivals still on the list are never pruned: they go when they are applied or ended.

## Notifications

The pass deletes a [push](notifications.md) once it was sent, skipped or failed more than the margin ago, and at least a day ago, since a sent push keeps the next one of its key from being sent for up to a day (`collapseSeconds`). It also deletes a push that was due as long ago (the margin, and at least a day) and never ended: no server sent it then, and it is too late now. So a margin of 0 never deletes a push that is about to be sent. `notifications` in the result counts them. No replay reads a push, so this step doesn't take the lock exclusively and never gives up. It deletes up to 1,000 at a time, each batch in a transaction of its own, and leaves one that a dispatcher or an action holds for the next pass.
