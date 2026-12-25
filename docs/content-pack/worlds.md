# Worlds

A world is what players may know as a server, zone or kingdom: a set of bases that plays apart from the others, which an operator can also pit against other worlds. (_Server_ in this repository only means a running instance of the engine.) The engine knows no world names: worlds are numbered from 1 in the order they opened, and each has a name.

## Opening worlds

A new database opens World 1 by itself, when the first server boots and before it serves anything, so a game with one world never has to open one. After you empty the database, restart the server: only a boot opens World 1. Several servers booting together open it once, and a server that dies while opening it leaves nothing behind: the next one opens it. A world's `openedAt` never changes.

An operator opens the next world now with `POST /admin/worlds` (see [Getting started](../getting-started.md)), optionally naming it; the default name is `World <number>`. The new world gets the number after the newest one's, also when two operators open one at the same moment: the second starts again and takes the next number. No world is ever deleted.

## Home world

Every base belongs to exactly one world, its home world, from its founding for good: no base is in none, and nothing moves a base to another world. An account has at most one base in each world (`BASE_LIMIT_REACHED`, 409). A player founds a base in the world it picks (`POST /bases { worldId }`, `UNKNOWN_WORLD` 404 for one that doesn't exist), or in the newest one, and `GET /accounts/me/bases` lists the account's bases with their worlds. Everything but the sign-in belongs to the base: resources, items, purchases and VIP, name, alliance, events, quests and sign-in rewards are each base's own, and nothing moves between an account's bases. Its home world decides its [alliance](alliances.md#worlds), the uniqueness of its [name](profiles.md), the [event rankings](events.md#leaderboards-and-freezing) and the [leaderboard of power](power.md#leaderboard) it and its alliance are in, and the world its event points count for.

## Maps

Each world has a map of its own. The pack's `map.json` lays out every one of them the same way: the same size, spawns and nodes (see [Map, encounters and marches](map-encounters-marches.md)). A base stands on one map, `mapWorldId` in its view, apart from its home world, `homeWorldId`. The two are the same until a base can visit another world's map in a war; then the home world still decides its alliance, name, rankings and the side its points count for, and the map decides where it stands and what its troops can reach. A base is founded on its world's map, on a block that no base of that map holds: the bases of other worlds don't count, so two worlds can each have a base on the same tile.

Anything that walks needs both ends on the same map: an attack, starting a rally on a base and joining a rally, a scout, a reinforcement and a transfer. Between two maps they are refused with `DIFFERENT_MAP` (409). It is checked once the target is known to exist and not to be the sender itself, before anything else about the target (its alliance or its shield, say), so a player learns no more about a base on another map than that map shows. Joining a rally checks the rally's map, the one its leader stood on when it started, after `OWN_RALLY` and `NOT_ALLIED`. A march, rally, scout, reinforcement or transfer already on its way stays on the map it started on: marches and rallies store that map (`world_id`). Anything that doesn't walk works from any map: alliance membership, chat, announcements and build help.

Any signed-in player can read any world's map at any time with `GET /map?worldId=` (see [Getting started](../getting-started.md)), whether it has a base there or not. It shows only the bases standing on that map, each marker with its `homeWorldId`, so a client can tell who is visiting, and that map's spawns and nodes.

Every world's spawns and nodes have a state of their own, though they have the same ids and tiles everywhere: a spawn defeated in one world is still up in the others, and a node held or emptied in one is untouched in the rest. A march to a spawn or a node goes to the one on its sender's map, and what is kept of it records that map: the [state of a spawn](map-encounters-marches.md#at-the-spawn), and the arrival rows of a node, so its replay, its [pruning](pruning.md) and the map's view read only that world's.

## Event rankings

Every world ranks its own bases and its own alliances in an event, live and frozen, with a first place and rank rewards of its own, so an old world's players take no prize from a new one's (see [Leaderboards and freezing](events.md#leaderboards-and-freezing)). Any player can read any world's rankings.

## Events for some worlds

An operator schedules an event window, or a schedule of them, for every world, also those that open later, or for some: `worldIds` on both create routes. A base takes part only in the windows for its home world (see [Windows for some worlds](events.md#windows-for-some-worlds)).

## Event scope

Each fact records the base's home world, alongside its alliance at the moment it lands (see [Timed events](events.md#facts)). A fact also scores, with the `world` coefficients (`scopes.world` on the template or a rule, default 1), for that world. A world's points in a window are the sum over its bases. Worlds have no tiers or rank rewards of their own. `GET /events/:eventId/leaderboard?scope=world` ranks the worlds against each other, and a window's freeze saves the world ranking with the others (see [Leaderboards and freezing](events.md#leaderboards-and-freezing)).

## Matches

A match pits worlds (two or more) against each other over a run of event windows, say a week of daily windows, each running its own template as that day's theme. The pack lists match formats in `matches.json` (optional):

```jsonc
[{ "id": "weekly", "victoryPoints": [1, 1, 1, 1, 1, 1, 3] }]
```

`victoryPoints` has one whole, non-negative number per window. Boot fails for an empty list, a number that isn't a whole non-negative one, or a repeated format id.

An operator creates a match (`POST /admin/matches`, see [Getting started](../getting-started.md)) from a format, its worlds (each must exist, `UNKNOWN_WORLD`) and one window per `victoryPoints` entry, in that order. The match creation fails with `UNKNOWN_MATCH_FORMAT` for a format the pack doesn't have, and with `INVALID_MATCH` for fewer than two worlds, a repeated world or window, a window count that doesn't match the format, or a window that [isn't for](events.md#windows-for-some-worlds) one of the match's worlds, which could never win it.

Nothing is paid or stored for a match when a window ends. A match's standings are worked out when they are read (`GET /matches/:matchId`) from each window's world ranking: once its rankings have [frozen](events.md#leaderboards-and-freezing), the match world with the most points in that window gets that window's victory points. Reading freezes nothing: until the freeze, also past the window's due time, its points are live. The ranking of each window is a [heavy read](power.md#what-a-page-costs) with a turn of its own, one after the other. A window of a match is frozen also when nobody scored in it. Worlds outside the match don't count, and a tie at the top, or no points at all, gives nobody anything. Until a window is final its points are live and it has no winner. A window that no longer exists (deleted while upcoming, or past the end of a stopped schedule) is final at once with no points, so nobody wins it and the match and its seasons can still be read and closed. Worlds are listed by victory points, ties to the lower world id. Standings can be read at any age: cleanup keeps the worlds' totals of every window a match counts after its [leaderboards are gone](events.md#history). A new match can't count a window past that history (`UNKNOWN_EVENT`).

## Leagues and seasons

A season puts worlds in leagues: ordered tiers, best first, each a list of world ids. An operator creates it (`POST /admin/seasons`, see [Getting started](../getting-started.md)) with its tiers, a `promote` and a `demote` count, the matches it counts, and its phases: named time ranges (say prep, warm-up, ranked), each `ranked` or not. Creating one fails with `INVALID_SEASON` for no tiers or an empty one, a world in two tiers, counts that aren't whole numbers or don't fit together (`promote + demote`) in every tier, or a phase that doesn't end after it starts. Every match and world must exist (`UNKNOWN_MATCH`, `UNKNOWN_WORLD`).

A world's season victory points are what it won in the season's matches, counting only windows that start inside a ranked phase; other phases are for practice. Standings are worked out when read (`GET /seasons/:seasonId`), each tier by victory points, ties to the lower world id.

Nothing ends a season on its own. When an operator closes it (`POST /admin/seasons/:id/close`), it first freezes the windows of its matches that are due and not frozen yet, as the freeze loop would, so a season never closes on provisional points; windows that aren't due yet count as they stand. If one of them can't be frozen yet (a base still fails to settle, or the window has ended while its template is missing from the pack), closing fails with 409 `CONFLICT`, and can be tried again. Then the top `promote` worlds of each tier move up a tier (none from the best) and the bottom `demote` move down (none from the last), by the standings then; the result is kept as the season's `nextTiers`, ready to start the next season with. A season closes once (`SEASON_CLOSED`). Closing reads the standings without waiting in the line of the heavy reads, so players' lists don't hold it up.
