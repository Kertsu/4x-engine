# Architecture

A pnpm workspace. Each module is a package, so an import that breaks the dependency graph fails the build.

| Module                   | Responsibility                                                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@4x-engine/core`        | Domain types and rules: production, timers, combat maths. Content-pack schemas, error codes, ports (interfaces) for storage, clock and randomness. Pure TypeScript, no I/O. |
| `@4x-engine/persistence` | Drizzle schema, migrations and repositories that implement core's storage ports on Postgres.                                                                                |
| `@4x-engine/application` | One service per feature (bases, marches, reports, map, alliances, accounts, pruning). Orchestrates core rules and repositories in one unit of work.                         |
| `@4x-engine/api`         | Fastify routes, auth, request validation and the error handler.                                                                                                             |
| `@4x-engine/bootstrap`   | The composition root and the only runnable module. Loads config, loads and validates the content pack, wires everything together and starts the server.                     |

## Module dependencies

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

`core` declares interfaces (repositories, clock, random source). `persistence` and `bootstrap` provide the implementations. Every rule in `core` can be tested without a database.

## Domain events

Features that react to what another one did, such as notifications, chat messages or live updates, don't make it import them. The action publishes a domain event; `DomainEventBus` in `application` delivers it, in-process and synchronously, to the listeners registered for it, inside the action's transaction and before its commit. A listener can also ask for work that runs only once the transaction has committed, for what happens outside the database. `domain-events.ts` lists every event. The rules for publishing and listening are in [conventions](conventions.md). Analytics is not to use it: it records many more events, starting in `core`, which has no bus.
