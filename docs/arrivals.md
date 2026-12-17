# On-time arrivals

What several players share, such as a march landing at a spawn or a transfer reaching another base, is processed once, when it happens, and its result is saved. What only affects one base stays lazy, as described in the [principles](../README.md#principles). This page is about the list and the worker that do that; each kind of arrival has its rules in its own page of the content pack.

**State today.** The list is in place and nothing adds to it yet: everything players see still works as before. Transfers are the first kind to move here (#257), then reinforcements, attacks, scouts, spawns, nodes and rallies. Catching a base up on its overdue arrivals when a request reads it, and failure handling, come with #256.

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

## Adding a kind

- Add the row with `arrivals.add` in the transaction that sends the movement, after locking every base it lists; `add` takes the map point's lock. Changing or removing a row (a recall) locks every base it lists first, then the row. Change an arrival's time only by updating its `arrivals` row; the foreign key carries it to `arrival_bases`.
- Never lock a base after a point's lock or an arrival's row.
- Give a stage from the list above, and a time no earlier than the last settle of the bases it lists.
