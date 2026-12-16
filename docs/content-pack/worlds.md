# Worlds

A world is what players may know as a server, zone or kingdom: a set of bases that plays apart from the others, which an operator can also pit against other worlds. (_Server_ in this repository only means a running instance of the engine.) The engine knows no world names: worlds are numbered from 1 in the order they opened, and each has a name.

## Opening worlds

A new database opens World 1 by itself, when the first server boots and before it serves anything, so a game with one world never has to open one. After you empty the database, restart the server: only a boot opens World 1. Several servers booting together open it once, and a server that dies while opening it leaves nothing behind: the next one opens it. A world's `openedAt` never changes.

An operator opens the next world now with `POST /admin/worlds` (see [Getting started](../getting-started.md)), optionally naming it; the default name is `World <number>`. The new world gets the number after the newest one's, also when two operators open one at the same moment: the second starts again and takes the next number. No world is ever deleted.

## Home world

Every base belongs to exactly one world, its home world, from its founding for good: no base is in none, and nothing moves a base to another world. An account has at most one base in each world (`BASE_LIMIT_REACHED`, 409). A player founds a base in the world it picks (`POST /bases { worldId }`, `UNKNOWN_WORLD` 404 for one that doesn't exist), or in the newest one, and `GET /accounts/me/bases` lists the account's bases with their worlds. Everything but the sign-in belongs to the base: resources, items, purchases and VIP, name, alliance, events, quests and sign-in rewards are each base's own, and nothing moves between an account's bases. Its home world decides its [alliance](alliances.md#worlds), the uniqueness of its [name](profiles.md) and the world its event points count for. Until worlds get maps of their own, every world shares the one map, and marches, scouts, reinforcements and transfers reach bases of any world.

## Event scope

Each fact records the base's home world, alongside its alliance at the moment it lands (see [Timed events](events.md#facts)). A fact also scores, with the `world` coefficients (`scopes.world` on the template or a rule, default 1), for that world. A world's points in a window are the sum over its bases. Worlds have no tiers or rank rewards of their own. `GET /events/:eventId/leaderboard?scope=world` ranks worlds like alliances, and finalising a window freezes the world ranking with the others (see [Leaderboards and finalisation](events.md#leaderboards-and-finalisation)).

## Matches

A match pits worlds (two or more) against each other over a run of event windows, say a week of daily windows, each running its own template as that day's theme. The pack lists match formats in `matches.json` (optional):

```jsonc
[{ "id": "weekly", "victoryPoints": [1, 1, 1, 1, 1, 1, 3] }]
```

`victoryPoints` has one whole, non-negative number per window. Boot fails for an empty list, a number that isn't a whole non-negative one, or a repeated format id.

An operator creates a match (`POST /admin/matches`, see [Getting started](../getting-started.md)) from a format, its worlds (each must exist, `UNKNOWN_WORLD`) and one window per `victoryPoints` entry, in that order. The match creation fails with `UNKNOWN_MATCH_FORMAT` for a format the pack doesn't have, and with `INVALID_MATCH` for fewer than two worlds, a repeated world or window, or a window count that doesn't match the format.

Nothing is paid or stored when a window ends. A match's standings are worked out when they are read (`GET /matches/:matchId`): each window's world ranking is finalised as its leaderboard would be (see [Leaderboards and finalisation](events.md#leaderboards-and-finalisation)), and once it is, the match world with the most points in that window gets that window's victory points. Worlds outside the match don't count, and a tie at the top, or no points at all, gives nobody anything. Until a window is final its points are live and it has no winner. A window that no longer exists (deleted while upcoming, or past the end of a stopped schedule) is final at once with no points, so nobody wins it and the match and its seasons can still be read and closed. Worlds are listed by victory points, ties to the lower world id. Standings can be read at any age: cleanup keeps the worlds' totals of every window a match counts after its [leaderboards are gone](events.md#history). A new match can't count a window past that history (`UNKNOWN_EVENT`).

## Leagues and seasons

A season puts worlds in leagues: ordered tiers, best first, each a list of world ids. An operator creates it (`POST /admin/seasons`, see [Getting started](../getting-started.md)) with its tiers, a `promote` and a `demote` count, the matches it counts, and its phases: named time ranges (say prep, warm-up, ranked), each `ranked` or not. Creating one fails with `INVALID_SEASON` for no tiers or an empty one, a world in two tiers, counts that aren't whole numbers or don't fit together (`promote + demote`) in every tier, or a phase that doesn't end after it starts. Every match and world must exist (`UNKNOWN_MATCH`, `UNKNOWN_WORLD`).

A world's season victory points are what it won in the season's matches, counting only windows that start inside a ranked phase; other phases are for practice. Standings are worked out when read (`GET /seasons/:seasonId`), each tier by victory points, ties to the lower world id.

Nothing ends a season on its own. When an operator closes it (`POST /admin/seasons/:id/close`), the top `promote` worlds of each tier move up a tier (none from the best) and the bottom `demote` move down (none from the last), by the standings then; the result is kept as the season's `nextTiers`, ready to start the next season with. A season closes once (`SEASON_CLOSED`).
