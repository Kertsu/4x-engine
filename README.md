# 4x-engine

A reusable backend for mobile 4X / base-builder games. The engine knows how a 4X game works: resources, buildings, timers, units, marches and events. It doesn't know which game it runs. Each game supplies a **content pack**, a folder of JSON that names the units, buildings and resources and holds the numbers. A new game is a new pack plus its own art and client, not a fork of this repo.

## Principles

- **Generic core, game content as data.** Engine code uses only generic nouns (player, world, base, resource, building, timer, queue, unit, role, encounter, march, tile, event, reward). A species, biome or theme name in engine code is a bug.
- **Packs are validated at startup.** Every pack file is checked against a Zod schema when the server boots. A broken pack stops the boot, and no player ever sees it.
- **New behaviour is a named feature.** If the data can't express something, the engine gains a small generic feature (`heal`, `stun`, `aura`) that packs switch on. It never gains `if (unit === "knight")`.
- **The server is authoritative.** Time, resources, combat and purchases are decided on the server. The client sends intents and displays results.
- **Timers are lazy, shared moments are on time.** What only affects one base is a timer: it stores `startedAt` and `endsAt`, and its state is computed when it is read. Production works the same way: `stored + rate × elapsed`, capped. Nothing ticks every second. What several players share is processed once, when it happens, and its result is saved: transfers, reinforcements and scouts arriving, rallies launching, and marches and rallies reaching a spawn or a base. Only marches to nodes are still worked out when read; they follow (see [on-time arrivals](docs/arrivals.md)).

## Docs

Each file covers one topic, so read only the one you need.

| Topic                                                  | File                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Stack, setup, environment and HTTP API                 | [docs/getting-started.md](docs/getting-started.md)                                         |
| Modules and their dependency graph                     | [docs/architecture.md](docs/architecture.md)                                               |
| On-time arrivals: list, worker, catch-up, failures     | [docs/arrivals.md](docs/arrivals.md)                                                       |
| Code layout, naming, errors, commits                   | [docs/conventions.md](docs/conventions.md)                                                 |
| Live updates over WebSocket                            | [docs/live-updates.md](docs/live-updates.md)                                               |
| Running a game on the engine                           | [docs/using-from-a-game.md](docs/using-from-a-game.md)                                     |
| Resources, buildings, units, training, and pack grants | [docs/content-pack/README.md](docs/content-pack/README.md)                                 |
| Building slots: several instances of one building      | [docs/content-pack/building-slots.md](docs/content-pack/building-slots.md)                 |
| Accounts, sessions and their tokens                    | [docs/content-pack/accounts.md](docs/content-pack/accounts.md)                             |
| Limits per account on the game's routes                | [docs/content-pack/rate-limits.md](docs/content-pack/rate-limits.md)                       |
| Pack identity, versions, serving, oldest app version   | [docs/content-pack/versioning.md](docs/content-pack/versioning.md)                         |
| Game days, weeks and months                            | [docs/content-pack/time.md](docs/content-pack/time.md)                                     |
| Research                                               | [docs/content-pack/research.md](docs/content-pack/research.md)                             |
| Items                                                  | [docs/content-pack/items.md](docs/content-pack/items.md)                                   |
| Drop tables and their chances                          | [docs/content-pack/drops.md](docs/content-pack/drops.md)                                   |
| Commanders and owning them                             | [docs/content-pack/commanders.md](docs/content-pack/commanders.md)                         |
| Base profiles                                          | [docs/content-pack/profiles.md](docs/content-pack/profiles.md)                             |
| Power                                                  | [docs/content-pack/power.md](docs/content-pack/power.md)                                   |
| Roles                                                  | [docs/content-pack/roles.md](docs/content-pack/roles.md)                                   |
| VIP                                                    | [docs/content-pack/vip.md](docs/content-pack/vip.md)                                       |
| Sign-in streaks                                        | [docs/content-pack/sign-in.md](docs/content-pack/sign-in.md)                               |
| Combat                                                 | [docs/content-pack/combat.md](docs/content-pack/combat.md)                                 |
| Map, encounters and marches                            | [docs/content-pack/map-encounters-marches.md](docs/content-pack/map-encounters-marches.md) |
| Rallies                                                | [docs/content-pack/rallies.md](docs/content-pack/rallies.md)                               |
| Reinforcements                                         | [docs/content-pack/reinforcements.md](docs/content-pack/reinforcements.md)                 |
| Resource transfers                                     | [docs/content-pack/transfers.md](docs/content-pack/transfers.md)                           |
| Scouting                                               | [docs/content-pack/scouting.md](docs/content-pack/scouting.md)                             |
| Attacking bases                                        | [docs/content-pack/attacking-bases.md](docs/content-pack/attacking-bases.md)               |
| Gathering                                              | [docs/content-pack/gathering.md](docs/content-pack/gathering.md)                           |
| Wounded and hospitals                                  | [docs/content-pack/wounded-and-hospitals.md](docs/content-pack/wounded-and-hospitals.md)   |
| Alliances                                              | [docs/content-pack/alliances.md](docs/content-pack/alliances.md)                           |
| Chat                                                   | [docs/content-pack/chat.md](docs/content-pack/chat.md)                                     |
| Push notifications                                     | [docs/content-pack/notifications.md](docs/content-pack/notifications.md)                   |
| Worlds and matches                                     | [docs/content-pack/worlds.md](docs/content-pack/worlds.md)                                 |
| Pruning                                                | [docs/content-pack/pruning.md](docs/content-pack/pruning.md)                               |
| Timed events                                           | [docs/content-pack/events.md](docs/content-pack/events.md)                                 |
| Prizes and claiming them                               | [docs/content-pack/prizes.md](docs/content-pack/prizes.md)                                 |
| Quests                                                 | [docs/content-pack/quests.md](docs/content-pack/quests.md)                                 |
| Store and purchases                                    | [docs/content-pack/store.md](docs/content-pack/store.md)                                   |
| Real-money receipts                                    | [docs/content-pack/receipts.md](docs/content-pack/receipts.md)                             |
| Analytics events                                       | [docs/content-pack/analytics.md](docs/content-pack/analytics.md)                           |
