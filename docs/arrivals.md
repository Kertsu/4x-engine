# On-time arrivals

What several players share, such as a march landing at a spawn or a transfer reaching another base, is processed once, when it happens, and its result is saved. What only affects one base stays lazy, as described in the [principles](../README.md#principles). This page is about the list and the worker that do that; each kind of arrival has its rules in its own page of the content pack.

**State today.** The list and the worker are in place, and no kind uses them yet: everything players see still works as before. Transfers are the first kind to move here (#257), then reinforcements, attacks, scouts, spawns, nodes and rallies. Catching a base up on its overdue arrivals when a request reads it, and failure handling, come with #256.

## The scheduled list

Each future shared moment is one row of `arrivals`, with the bases it lists in `arrival_bases`, added in the transaction that sends the movement and deleted in the transaction that saves its result, so it is applied exactly once; a crash half-way rolls both back, and it runs again. A row holds:

| Column                 | What it is                                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `id`                   | The arrival's id, a random uuid.                                                                                  |
| `kind`                 | Which handler applies it, such as `transfer`.                                                                     |
| `rank`                 | The rank of its stage (below), saved so that every server orders it alike.                                        |
| `due_at`               | When it happens, to the millisecond, as a `Date` holds it, so the database orders alike.                          |
| `arrival_bases`        | The bases it lists, one row each, with its time and rank. One that will add another arrival lists that one's too. |
| `world_id`, `point_id` | Its map point, if any: the world whose map it is on, and `spawn:<id>` or `node:<id>` there.                       |
| `detail_id`            | The row with its details in its kind's own table. The list never copies an army or a cargo.                       |

A row is made with `scheduleArrival`, which sorts the bases and sets the rank from the stage. Three indexes serve the queries: `(due_at, rank, id)` on `arrivals` for "due by now, first to last", `(base_id, due_at, rank, arrival_id)` on `arrival_bases` for "of this base, first to last", and `(world_id, point_id, due_at, rank, id)` on `arrivals` for "at this point, first to last". A foreign key on `(arrival_id, due_at, rank)` keeps the copies in `arrival_bases` equal to the arrival's, also when its time changes, and deletes them with it. So whether anything earlier holds an arrival back is one step into an index for each of its bases and points, however many arrivals a base has waiting.

## Order

Arrivals are processed by `due_at`, then by stage, then by id (`compareScheduledArrivals` in `core`, the only place this order is written down). At the same instant the stages go:

1. rallies launching,
2. gathering ending,
3. reinforcements arriving,
4. marches and rallies reaching a spawn or a node,
5. attacks and rallies reaching a base,
6. transfers arriving,
7. scouts arriving.

The rank is saved with the row, ten apart (10 to 70), so a server that doesn't know a kind still orders it like the others, and a stage can later go between two without renumbering. Ids compare the way Postgres compares uuids, so the database lists them in the same order.

An arrival can't run while an earlier one involving one of its bases or its map point is still on the list. Unrelated arrivals run side by side, also those at the same point of another world's map.

**Involved through a place.** A base is also involved in the arrivals at the places its troops are at: a node it holds, the base of an ally it is stationed at, a rally it is in. Those places change after an arrival is listed (a node changes hands), so they aren't saved in the list; each kind says where bases are involved now (`involvedAt`), and `involvementOf` in `application` puts the answers of every kind together: the bases, and the points and bases where they are involved. The worker uses it for the order, and catch-up (#256) for a base's overdue arrivals (`arrivals.overdueInvolving`). Every kind that adds bases to an arrival through `otherBaseIds` (a node's holder) answers the other way round in `involvedAt` (where the holder is involved), so an earlier arrival at a node holds back the later arrivals of its holder, also while it waits for its locks or fails.

A base becomes involved at a place only through an arrival there, or, outside one (a request that stations troops at a node), under the place's lock once no earlier arrival is waiting there: `mayJoinPlaces` in `application` takes the lock and checks. Otherwise an arrival at the place that waits (its bases are busy, or it fails) would come to involve the base later, after the base's own later arrivals had run, and apply to it out of order. The locks of the base alone don't prevent that.

**New kinds with places take two deploys.** A server can only ask the kinds it knows where bases are involved. While some servers don't know a kind with `otherBaseIds` or `involvedAt`, they apply the later arrivals of a holder before that kind's earlier arrival at the holder's node, which they leave alone. So such a kind is brought in with two deploys: the first teaches every server the kind, and only the second starts to add its arrivals.

## The worker

`ArrivalService` in `application` runs on every server, every `ARRIVALS_POLL_SECONDS` (default 1; see [getting started](getting-started.md#setup)). A pass takes the due arrivals that nothing earlier holds back, by the server's own clock, at most 100 at a time, and processes each in a transaction of its own:

1. Read the row, without a lock, and plan the bases it involves: those it lists, and those its kind adds (`otherBaseIds`, such as a node's holder). Add where those are involved (`involvementOf`) and its own point.
2. Lock those bases in ascending id order, then those points, then the row itself (see [lock order](conventions.md)). The bases and points are waited for at most half a second (or the ordinary lock limit, if shorter): then the arrival is left for the next pass, so a player's long action holds up nothing else.
3. If the row is gone, someone else applied or removed it: go on. If the bases it involves, its point or where they are involved changed, start again in a new transaction.
4. Check that no earlier arrival lists one of those bases or is at one of those points. This comes after the locks: one that was added while this waited is committed by then.
5. Settle every base it involves to `due_at`, let its kind apply it, save the bases and delete the row.

The kind's result is dated `due_at`, however late it ran: a wall finished at 10:04 counts in a fight at 10:05. After applying an arrival, the worker takes the next due ones of its bases and point (`overdueInvolving`, one step into each index) and puts them at the end of its queue, so it goes along a base's chain without searching the whole list for each, and arrivals found by the search in between don't wait for the chain. It searches again after every 100 it took, and at once when the queue is empty and it applied something, so a backlog doesn't wait for the next pass. An arrival found to wait where its bases are involved, which the search can't tell, stays out of the searches for the rest of the pass, so it doesn't come back before the arrivals after it; it comes back as the next of one applied meanwhile, or in the next pass. A pass leaves out at most 1,000 arrivals (waiting, busy or failing) and then ends, which keeps the list it sends with each search short. The search itself still steps over the due arrivals that are held back, one step into an index each: at 20,000 of one base it takes 0.1 to 0.2 s, and a backlog of one base is applied at the speed of its transactions (about 50 a second in the tests' container), with unrelated arrivals in between. It stops between two arrivals when the server stops, and finishes the one in progress.

**A pass ends after about 10 seconds** (`PASS_MS`), besides the arrival in progress, also while others keep coming; the next one goes on within a second. So what it did reaches the log within about that time (it is logged when the pass ends, also when it fails or the server stops), and an arrival it left out, such as one whose base was busy, is tried again.

**Clocks.** What is due is decided by the clock of the server that processes it, as everywhere else. A server whose clock is ahead may process an arrival up to that much early; its result is still dated `due_at`. Until catch-up (#256) exists, a request, or other work such as an [account's deletion](content-pack/accounts.md#when-it-is-carried-out), can also save a base past the time of an arrival that hasn't run yet; that arrival then applies to the base as it is, since a settle never goes back.

**Kinds.** A kind is an `ArrivalKind` in `application` (`apply`, and `end`, which ends it safely for failure handling), registered in `ARRIVAL_KINDS`, the one list a server knows. A kind may publish domain events through its repositories: the worker uses the server's bus, so its listeners get them and the shutdown waits for their after-commit work.

## What can't run

- **A kind this server doesn't know**, as during a deploy: the row stays for a server that knows it. Every minute the server warns of how many there are of each such kind.
- **A kind that throws, or an arrival that runs past a time limit** (a query, its transaction, or an idle moment, such as a long settle): the transaction rolls back and the arrival stays. This server tries it again after 1 second, then 2, 4 and so on, at most every minute, and logs each try. Until #256 brings failure handling, that goes on until the code is fixed or an operator removes the row; nothing is cancelled.

Either way the row holds back the later arrivals of its bases and its map point, and nothing else. A database that can't be reached, a lost connection, or a limit hit before the arrival's work started (no free connection, the work lock) ends the pass; the next one tries again.

## Connections

The worker has a lane of its own, which holds one connection at a time: the other loops share one other lane, where a maintenance step may take minutes. So background work holds at most two connections of a server's pool, and `DATABASE_POOL_SIZE` is at least 3. Arrivals still wait for the work lock like every request while maintenance holds it alone.

**Not on time when requests fill the pool.** The lane takes its connection from the same pool as requests, when it needs one. While requests hold every connection, it waits like a request (`connection_limit` after `DATABASE_CONNECTION_TIMEOUT_SECONDS`), and arrivals are late until a connection is free. A connection kept for the lane would fix that; it isn't built yet.

## Adding a kind

- Add the row with `arrivals.add` in the transaction that sends the movement, after locking every base it lists; `add` takes the map point's lock. Changing or removing a row (a recall) locks every base it lists first, then the row. Change an arrival's time only by updating its `arrivals` row; the foreign key carries it to `arrival_bases`.
- Never lock a base after a point's lock or an arrival's row, and never take a name's or a block's lock in `apply` or `end`: work that holds both takes those before the points (see [lock order](conventions.md)).
- A kind whose arrivals involve bases that they don't list (`otherBaseIds`) says in `involvedAt` where those bases are involved. A base becomes involved at a place only through an arrival there, or under the place's lock once nothing earlier waits there (`mayJoinPlaces`); whatever changes it also holds the locks of those bases.
- Such a kind comes in two deploys: one that every server knows it from, then one that adds its arrivals.
- Give a stage from the list above, and a time no earlier than the last settle of the bases it lists.
- Write `apply` and `end` with the existing core rules, and register the kind in `ARRIVAL_KINDS`.
