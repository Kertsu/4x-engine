# Groups

A group is a set of colonies an operator pits against other sets: a shard, a server, a region, whatever the game calls it. Groups are opt-in: a game that never assigns one has none, and every colony stays outside all of them. The engine knows no group names; a group id is any string the operator picks.

## Membership

A colony is in at most one group at a time. Every stint is kept with its `joinedAt` and `leftAt` (null while it lasts), dated when the change is made, so the past never changes. A stint covers `(joinedAt, leftAt]`, as an alliance stint does: a change takes effect just after the moment it is made. An operator assigns a colony with `PUT /admin/colonies/:colonyId/group` (see [Getting started](../getting-started.md)), which settles the colony first, so what landed before counts for its old group. Assigning a colony to the group it is in already changes nothing.

## Event scope

Each fact records the colony's group at the moment it lands, alongside its alliance (see [Timed events](events.md#facts)). A fact of a colony in a group also scores, with the `group` coefficients (`scopes.group` on the template or a rule, default 1), for the group recorded on the fact. The colony keeps what it gave each group, so points stay with the old group after a move. A group's points in a window are the sum over every colony that gave it any. Groups have no tiers or rank rewards of their own. `GET /events/:eventId/leaderboard?scope=group` ranks groups like alliances, and finalising a window freezes the group ranking with the others (see [Leaderboards and finalisation](events.md#leaderboards-and-finalisation)).
