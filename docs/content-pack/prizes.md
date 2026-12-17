# Prizes

A prize is something a base won that waits until its player collects it, such as a place in an event ranking. Nothing is credited when it is won: the player claims it, when their storage has room. A prize never changes after it is won, whatever later happens to the pack or to what it was won in.

## What a prize holds

Each prize is a row of `prizes`: `{ id, baseId, kind, sourceId, details, reward, createdAt, expiresAt, claimedAt }`.

- `kind` says what it is for, and `sourceId` what it was won in. A base wins at most one prize of a kind per source. Kinds so far:
    - `event.ranked`: a place in a window's frozen rankings, `sourceId` the window's id; see [Leaderboards and freezing](events.md#leaderboards-and-freezing) for its `details`. It expires the template's `prizeExpiresDays` after the freeze, or never.
- `details` is what the player is shown about it, as plain JSON. Each kind says what it holds.
- `reward` is `{ resources, items }`, copied when the prize is won.
- `expiresAt` is null for a prize that waits for good. An expired prize can't be claimed or seen, and what it held is lost.
- `claimedAt` is set once when it is claimed.

## Seeing and claiming

`GET /bases/:id/prizes` lists the base's prizes that can be claimed, newest first, 50 a page. Each comes with a `preview { resources, debtPaid, items, overflow }`: what a claim would give the base as it is at that moment. Resources go through the [economy](README.md#resources) as any reward does: debt is paid first (`debtPaid`), then storage fills up to its cap (`resources`), and what doesn't fit is `overflow`, which a claim loses. Premium resources and items have no cap. Each prize is previewed on its own. Until the player claims, nothing is lost, so they can make room first. The base view's `unclaimedPrizes` counts them.

A claim locks the base, settles it, credits the reward and marks the prize claimed in the same transaction, and answers with what it gave: `{ claimed, resources, debtPaid, items, overflow, unclaimed }`, where `unclaimed` is how many are left. It records no [facts](events.md#facts), so a claim scores in no event or quest.

- `POST /bases/:id/prizes/:prizeId/claim` claims one prize.
- `POST /bases/:id/prizes/claim` with `{ all: true }` claims all of them in one save, credited together, at most 200 (`CLAIM_ALL_LIMIT`) at a time, newest first; `unclaimed` says how many are left for the next one. With none it claims nothing.

Both are [player actions](../getting-started.md#sending-a-request-twice): a repeat with the same key gets the first answer and pays nothing. Two claims of one prize wait for each other on the base's lock, and the second gets 409 `PRIZE_ALREADY_CLAIMED`. A prize of another base, an expired one (also one that expired while the claim waited for the base, or that cleanup deleted meanwhile) and an unknown one are 404 `UNKNOWN_PRIZE`. A claim locks the prizes it credits, so cleanup can't delete them under it.

## Cleanup

[Maintenance](pruning.md#prizes) deletes a prize the margin after it was claimed or expired. One without `expiresAt` that nobody claimed is never deleted.
