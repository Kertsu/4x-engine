# Groups

A group is a set of colonies an operator pits against other sets: a shard, a server, a region, whatever the game calls it. Groups are opt-in: a game that never assigns one has none, and every colony stays outside all of them. The engine knows no group names; a group id is any string the operator picks.

## Membership

A colony is in at most one group at a time. Every stint is kept with its `joinedAt` and `leftAt` (null while it lasts), dated when the change is made, so the past never changes. A stint covers `(joinedAt, leftAt]`, as an alliance stint does: a change takes effect just after the moment it is made. An operator assigns a colony with `PUT /admin/colonies/:colonyId/group` (see [Getting started](../getting-started.md)), which settles the colony first, so what landed before counts for its old group. Assigning a colony to the group it is in already changes nothing.

## Event scope

Each fact records the colony's group at the moment it lands, alongside its alliance (see [Timed events](events.md#facts)). A fact of a colony in a group also scores, with the `group` coefficients (`scopes.group` on the template or a rule, default 1), for the group recorded on the fact. The colony keeps what it gave each group, so points stay with the old group after a move. A group's points in a window are the sum over every colony that gave it any. Groups have no tiers or rank rewards of their own. `GET /events/:eventId/leaderboard?scope=group` ranks groups like alliances, and finalising a window freezes the group ranking with the others (see [Leaderboards and finalisation](events.md#leaderboards-and-finalisation)).

## Matches

A match pits groups (two or more) against each other over a run of event windows, say a week of daily windows, each running its own template as that day's theme. The pack lists match formats in `matches.json` (optional):

```jsonc
[{ "id": "weekly", "victoryPoints": [1, 1, 1, 1, 1, 1, 3] }]
```

`victoryPoints` has one whole, non-negative number per window. Boot fails for an empty list, a number that isn't a whole non-negative one, or a repeated format id.

An operator creates a match (`POST /admin/matches`, see [Getting started](../getting-started.md)) from a format, its groups and one window per `victoryPoints` entry, in that order. The match creation fails with `UNKNOWN_MATCH_FORMAT` for a format the pack doesn't have, and with `INVALID_MATCH` for fewer than two groups, a repeated group or window, or a window count that doesn't match the format.

Nothing is paid or stored when a window ends. A match's standings are worked out when they are read (`GET /matches/:matchId`): each window's group ranking is finalised as its leaderboard would be (see [Leaderboards and finalisation](events.md#leaderboards-and-finalisation)), and once it is, the match group with the most points in that window gets that window's victory points. Groups outside the match don't count, and a tie at the top, or no points at all, gives nobody anything. Until a window is final its points are live and it has no winner. Groups are listed by victory points, ties to the lower group id.
