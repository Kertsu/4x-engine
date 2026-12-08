# 4x-engine

A reusable backend for mobile 4X / colony-builder games. The engine knows how a 4X game works: resources, buildings, timers, units, marches and events. It doesn't know which game it runs. Each game supplies a **content pack**, a folder of JSON that names the units, buildings and resources and holds the numbers. A new game is a new pack plus its own art and client, not a fork of this repo.

## Principles

- **Generic core, game content as data.** Engine code uses only generic nouns (player, colony, resource, building, timer, queue, unit, role, encounter, march, tile, event, reward). A species, biome or theme name in engine code is a bug.
- **Packs are validated at startup.** Every pack file is checked against a Zod schema when the server boots. A broken pack stops the boot, and no player ever sees it.
- **New behaviour is a named feature.** If the data can't express something, the engine gains a small generic feature (`heal`, `stun`, `aura`) that packs switch on. It never gains `if (unit === "knight")`.
- **The server is authoritative.** Time, resources, combat and purchases are decided on the server. The client sends intents and displays results.
- **Timers are lazy.** A timer stores `startedAt` and `endsAt`, and its state is computed when it is read. Production works the same way: `stored + rate × elapsed`, capped. Nothing ticks every second.

## Content pack

```
content/<game>/
  resources.json   buildings.json   units.json   classDamage.json   encounters.json   colony.json   roles.json   events.json
```

```jsonc
// units.json (one entry); the file is optional
{
    "id": "knight",
    "trainCost": { "food": 400, "gold": 10 },
    "trainSeconds": 90,
    "trainedIn": "barracks",
    "requires": [{ "buildingId": "hall", "level": 2 }],
    "class": "class-b",
    "stats": { "hp": 30, "atk": 6, "def": 50, "speed": 2 },
}
```

```jsonc
// buildings.json (one level of a building): levels[i] describes level i + 1
{
    "cost": { "food": 400 },
    "buildSeconds": 300,
    "productionPerHour": { "bread": 720 },
    "consumptionPerHour": { "food": 1080 },
    "storage": { "bread": 1000 },
    "trainCapacity": 50,
    "grants": { "marches": 1 },
    "requires": [{ "buildingId": "hall", "level": 3 }],
}
```

`requires` lists settled building levels needed before this level can start. A level can't require its own building at that level or higher. A building with `consumptionPerHour` runs all or nothing: it stops (consuming and producing nothing) while any input is empty, and while every one of its outputs is at its cap, so a full store never wastes inputs. Production is computed in segments: rates hold until a resource empties or fills, then they're recomputed. A starved building restarts at the next settle once its input is above 0.

`grants` holds capacities the engine understands: `marches` (how many marches may be out at once) and `marchSize` (the most units in total one march may carry). A colony's total is `colony.json`'s `grants` (default `{ "marches": 1 }`) plus the grants of each building's current level, like `storage`. If no source sets `marchSize`, marches have no size cap; once any source sets it, the cap is the sum of the sources that do, so existing packs keep working. Unknown keys fail validation. Later sources (research, items) will add to the same keys.

A unit trains in `trainedIn`, which must be at level 1 or higher, and `requires` works as it does for buildings. Training `count` units deducts `count × trainCost` up front and takes `count × trainSeconds`; every unit arrives at once when the job ends. A building level can set `trainCapacity`, the most units one job may hold when that building is a unit's `trainedIn`; without it there is no limit. Each colony has one training queue, separate from the build queue. `stats` is optional; a unit without it can be trained but can't fight (see Combat). Upkeep and housing aren't part of the pack.

### Combat

`resolveCombat(pack, attacker, defender, modifiers?)` in core takes two armies (`{ unitId: count }`) and returns `winner` (`attacker`, `defender` or `draw`), `rounds` and each side's losses. It is pure and deterministic: no randomness.

- Modifiers are applied first: `{ attacker?, defender? }`, each a list of `{ stat, percent, class?, when? }` (`stat` is `hp`, `atk`, `def` or `speed`; `when` is `always` (default), `attacking` or `defending`). A modifier counts for units of `class` only, if set, and only while its side has that role. Matching percentages add up: `stat × (1 + Σpercent / 100)`, floored at 0 (`INVALID_MODIFIER` if hp reaches 0). The engine doesn't care where a modifier came from.
- Each stack starts with an hp pool of `count × hp`. Units standing = `ceil(pool / hp)`, so a damaged unit still fights.
- Within a round, stacks strike in descending `speed` (default 0). Stacks of equal speed, on either side, strike at once; a stack wiped out before its turn deals no damage.
- A striking stack deals `standing × atk`, split over the enemy stacks by their share of remaining hp. Each target takes `share × classDamage[strikerClass][targetClass] × 100 / (100 + def)`; a missing class or table entry means 1.
- The fight ends when a side has no units standing, or after 20 rounds (a draw). Both sides wiped out, or both armies empty, is a draw; an empty side loses to any army.

`classDamage.json` is optional, e.g. `{ "ranged": { "heavy": 1.2 } }`. Every class in it must be used by some unit.

Every unit in a fight needs `stats` (`UNIT_CANNOT_FIGHT` otherwise). Balance lives in the pack's numbers. Combat is reached through marches.

### Encounters and marches

```jsonc
// encounters.json (one entry); the file is optional
{
    "id": "encounter-a",
    "travelSeconds": 60,
    "levels": [
        { "army": { "unit-a": 2 }, "reward": { "alpha": 300 } },
        { "army": { "unit-a": 5 }, "reward": { "alpha": 600 } },
    ],
}
```

An encounter is a hostile army to fight (PvE); each game names and themes its own. `levels[i]` is level i + 1, so the pack sets the max level (15 in one game, 30 in another). Each level's `army` units must exist and have `stats`; `reward` resources must exist. Encounters aren't on a map or depleted yet: every march meets the full army of the chosen level.

Sending a march takes the units out of the colony at once; at most `marches` (see `grants`) can be out together (`MARCH_LIMIT_REACHED`), and one march carries at most `marchSize` units in total, if a cap is set (`MARCH_SIZE_EXCEEDED`). Each march runs its own timers. At `arrivesAt` (`startedAt + travelSeconds`) the fight is `resolveCombat(pack, army, levels[level - 1].army)`. At `returnsAt` (another `travelSeconds` later) survivors rejoin the colony and, on a win, the reward is added up to the storage caps (a draw or loss gives nothing). Losses are permanent. The phase is `outbound`, `returning` or `done`, computed on read. The last 5 returned marches are kept as battle reports. `travelSeconds` stands in for distance until there is a map.

The engine treats `"knight"`, `"food"` and `"barracks"` as opaque ids. Balance changes are pack edits and ship without a client update.

## Project structure

A pnpm workspace. Each module is a package, so an import that breaks the dependency graph fails the build.

| Module                   | Responsibility                                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@4x-engine/core`        | Domain types and rules: production, timers, combat maths. Content-pack schemas, error codes, ports (interfaces) for storage and clock. Pure TypeScript, no I/O. |
| `@4x-engine/persistence` | Drizzle schema, migrations and repositories that implement core's storage ports on Postgres.                                                                    |
| `@4x-engine/application` | One service per use case: start a build, train units, collect resources, send a march. Orchestrates core rules and repositories.                                |
| `@4x-engine/api`         | Fastify routes, auth, request validation and the error handler. Pushes events over WebSocket.                                                                   |
| `@4x-engine/bootstrap`   | The composition root and the only runnable module. Loads config, loads and validates the content pack, wires everything together and starts the server.         |

### Module dependencies

The graph is acyclic.

```
       bootstrap
           |
          api
           |
      application
        /     \
     core <- persistence
```

`core` declares interfaces (repositories, clock). `persistence` and `bootstrap` provide the implementations. Every rule in `core` can be tested without a database.

## Stack

TypeScript (Node 24), Fastify, Postgres 17 via Drizzle, Zod, WebSocket. Tests run against a real Postgres in a container.

## Getting started

```bash
pnpm install
pnpm build      # tsc -b over every module, in dependency order
pnpm test       # builds, then unit tests (core) and integration tests (bootstrap)
pnpm check      # oxfmt --check, type-aware oxlint (warnings fail), tsc
pnpm fmt        # format in place; `oxlint --type-aware --fix` applies lint fixes
```

Integration tests start a `postgres:17` container with Testcontainers, so Docker must be running. To use an existing, disposable database instead, set `TEST_DATABASE_URL=postgres://...`.

Run the server against the fixture pack (migrations run on boot):

```bash
DATABASE_URL=postgres://... CONTENT_PACK=./content/fixture pnpm --filter @4x-engine/bootstrap start
```

`AUTH_SECRET` signs dev tokens (default `dev-secret`) and `PORT` defaults to 3000. After editing `modules/persistence/src/schema.ts`, run `pnpm build && pnpm --filter @4x-engine/persistence db:generate <snake_case_name>` to add a migration. Files are named `<UTC yyyyMMddHHmmss>_<name>.sql`.

### API

| Method | Path                     | Notes                                                                                                                                                                                                                                      |
| ------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST` | `/accounts`              | `{ name }` returns `{ accountId, token }`. Dev auth only.                                                                                                                                                                                  |
| `POST` | `/colonies`              | Founds the caller's one colony with the pack's starting resources.                                                                                                                                                                         |
| `GET`  | `/colonies/:id`          | State settled to now: resources (`perHour` is net of consumption), caps, buildings, `buildQueue`, `units`, `trainingQueue`, `marches`, `marchLimit` and `marchSize` (null when there is no cap; see below).                                |
| `POST` | `/colonies/:id/builds`   | `{ buildingId }` starts the next level. Returns 409 `QUEUE_BUSY`, `PREREQUISITE_NOT_MET` or `INSUFFICIENT_RESOURCES` when it can't.                                                                                                        |
| `POST` | `/colonies/:id/marches`  | `{ encounterId, level, army: { unitId: count } }` sends a march. 400 `UNKNOWN_ENCOUNTER`, `INVALID_LEVEL`, `UNKNOWN_UNIT`, `INVALID_COUNT`, `UNIT_CANNOT_FIGHT`; 409 `MARCH_LIMIT_REACHED`, `MARCH_SIZE_EXCEEDED` or `INSUFFICIENT_UNITS`. |
| `POST` | `/colonies/:id/training` | `{ unitId, count }` (count 1–10000) starts training. 400 `UNKNOWN_UNIT`; 409 `TRAINING_BUSY`, `TRAINING_BUILDING_NOT_BUILT`, `TRAINING_CAPACITY_EXCEEDED`, `PREREQUISITE_NOT_MET` or `INSUFFICIENT_RESOURCES`.                             |

`marches` is a list, oldest first, of `{ id, encounterId, level, army, phase, startedAt, arrivesAt, returnsAt, result }`; `result` is null until arrival, then `{ winner, rounds, attackerLosses, defenderLosses }`.

Send `Authorization: Bearer <token>` on every colony route.

## Using it from a game

A game repo depends on a released version of the engine and points it at its own pack:

```bash
CONTENT_PACK=./content/my-game pnpm --filter @4x-engine/bootstrap start
```

Engine fixes reach every game when the game upgrades its engine version, so nothing is copied between games.
