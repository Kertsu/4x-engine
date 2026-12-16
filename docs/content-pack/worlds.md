# Worlds

A world is a set of bases an operator pits against other sets: a shard, a server, a region, whatever the game calls it. Worlds are opt-in: a game that never assigns one has none, and every base stays outside all of them. The engine knows no world names; a world id is any string the operator picks.

## Membership

A base is in at most one world at a time. Every stint is kept with its `joinedAt` and `leftAt` (null while it lasts), dated when the change is made, so the past never changes. A stint covers `(joinedAt, leftAt]`, as an alliance stint does: a change takes effect just after the moment it is made. An operator assigns a base with `PUT /admin/bases/:baseId/world` (see [Getting started](../getting-started.md)), which settles the base first, so what landed before counts for its old world. Assigning a base to the world it is in already changes nothing. A base in an [alliance](alliances.md#worlds) can't move to another world (`IN_ALLIANCE`, 409); it leaves the alliance first. A move drops the base's request to join an alliance. Alliances belong to their founder's world, and only bases of that world join them.

[Profile name](profiles.md) uniqueness follows the open stint. A move that would duplicate a name in the destination (including the namespace of bases in no world) fails atomically with `NAME_TAKEN`. Moves at the same timestamp keep only the last assignment from that time onward.

## Event scope

Each fact records the base's world at the moment it lands, alongside its alliance (see [Timed events](events.md#facts)). A fact of a base in a world also scores, with the `world` coefficients (`scopes.world` on the template or a rule, default 1), for the world recorded on the fact. The base keeps what it gave each world, so points stay with the old world after a move. A world's points in a window are the sum over every base that gave it any. Worlds have no tiers or rank rewards of their own. `GET /events/:eventId/leaderboard?scope=world` ranks worlds like alliances, and finalising a window freezes the world ranking with the others (see [Leaderboards and finalisation](events.md#leaderboards-and-finalisation)).

## Matches

A match pits worlds (two or more) against each other over a run of event windows, say a week of daily windows, each running its own template as that day's theme. The pack lists match formats in `matches.json` (optional):

```jsonc
[{ "id": "weekly", "victoryPoints": [1, 1, 1, 1, 1, 1, 3] }]
```

`victoryPoints` has one whole, non-negative number per window. Boot fails for an empty list, a number that isn't a whole non-negative one, or a repeated format id.

An operator creates a match (`POST /admin/matches`, see [Getting started](../getting-started.md)) from a format, its worlds and one window per `victoryPoints` entry, in that order. The match creation fails with `UNKNOWN_MATCH_FORMAT` for a format the pack doesn't have, and with `INVALID_MATCH` for fewer than two worlds, a repeated world or window, or a window count that doesn't match the format.

Nothing is paid or stored when a window ends. A match's standings are worked out when they are read (`GET /matches/:matchId`): each window's world ranking is finalised as its leaderboard would be (see [Leaderboards and finalisation](events.md#leaderboards-and-finalisation)), and once it is, the match world with the most points in that window gets that window's victory points. Worlds outside the match don't count, and a tie at the top, or no points at all, gives nobody anything. Until a window is final its points are live and it has no winner. A window that no longer exists (deleted while upcoming, or past the end of a stopped schedule) is final at once with no points, so nobody wins it and the match and its seasons can still be read and closed. Worlds are listed by victory points, ties to the lower world id. Standings can be read at any age: cleanup keeps the worlds' totals of every window a match counts after its [leaderboards are gone](events.md#history). A new match can't count a window past that history (`UNKNOWN_EVENT`).

## Leagues and seasons

A season puts worlds in leagues: ordered tiers, best first, each a list of world ids. An operator creates it (`POST /admin/seasons`, see [Getting started](../getting-started.md)) with its tiers, a `promote` and a `demote` count, the matches it counts, and its phases: named time ranges (say prep, warm-up, ranked), each `ranked` or not. Creating one fails with `INVALID_SEASON` for no tiers or an empty one, a world in two tiers, counts that aren't whole numbers or don't fit together (`promote + demote`) in every tier, or a phase that doesn't end after it starts. Every match must exist (`UNKNOWN_MATCH`).

A world's season victory points are what it won in the season's matches, counting only windows that start inside a ranked phase; other phases are for practice. Standings are worked out when read (`GET /seasons/:seasonId`), each tier by victory points, ties to the lower world id.

Nothing ends a season on its own. When an operator closes it (`POST /admin/seasons/:id/close`), the top `promote` worlds of each tier move up a tier (none from the best) and the bottom `demote` move down (none from the last), by the standings then; the result is kept as the season's `nextTiers`, ready to start the next season with. A season closes once (`SEASON_CLOSED`).
