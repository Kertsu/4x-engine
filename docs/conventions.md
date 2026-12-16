# Conventions

The layers above stay as they are; these keep the code inside them consistent.

**Layout.** Inside each module, code is grouped by feature, not by kind: `core/src/march/` holds the march model, its errors and its commands, and `api/src/march/` its routes and request schemas. One main type or one group of closely related functions per file, named after it in kebab-case (`pg-base-repository.ts`, `base-service.ts`). Each module's `index.ts` is the only entry point other modules import.

| Module        | Per feature                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`        | `<feature>.ts` (model and pure rules), `<feature>-errors.ts`, `<feature>-repository.ts` (the port), `<feature>-commands.ts` (settle, then change) |
| `persistence` | `repository/pg-<feature>-repository.ts`, `mapper/` for row conversions                                                                            |
| `application` | `<feature>-service.ts` (one class, one method per use case), `<feature>-view.ts`                                                                  |
| `api`         | `<feature>-routes.ts`, with the feature's request schemas named `<Action>Request` / `<Thing>Params`                                               |

**Naming.** Names are spelled out: `base`, `march`, `resourceId`, `repositories`, never `c`, `m`, `rid`, `r`. A `get*` function returns the thing or throws; a `find*` function returns it or null; a `require*` function returns nothing and throws when a rule is broken. Classes take what they use in the constructor as `private readonly` fields.

**Array types.** Use `Array<T>` for mutable arrays and `ReadonlyArray<T>` for readonly arrays.

**Errors.** Each feature declares its codes with `defineErrors` in its own `<feature>-errors.ts`. Every exported operation that can fail says in its doc comment which codes it throws and when ("Throws `QUEUE_BUSY` when every build queue is taken").

**Numbers.** No unexplained literals in rules: name the constant (`MAX_COMBAT_ROUNDS`, `KEPT_REPORTS`) and use the shared helpers in `core/src/shared/` for time (`addSeconds`, `MS_PER_HOUR`), percents (`percentOf`, `withBonus`) and amounts.

**Functions.** A function with more than a few optional inputs takes them as one options object (see `settle`'s `SettleInputs`). Blank lines separate a function's steps: load, check, change, save.

**Saving a base.** A save writes only what changed. Parts of a base with tables of their own are compared by id with the rows in the database, under the base's lock: insert the new ones, update the changed ones, delete the ones that are gone, and send nothing when nothing changed. Don't delete and insert a whole set, and don't compare with the base as it was loaded.

**Reports.** A rule files a report with `fileReport` on `base.reports`, and the save adds it to the inbox. That list is always loaded empty, so a rule can't use it to find out whether something happened before: it needs its own record, such as a stored result or the fights a march has reported (`reportedAttackIds`). The base's last settle (`resourcesAt`) is such a record only when whoever caused the event locked this base too; otherwise the base can settle past an event that isn't committed yet, and never report it. When a report is all that happens to another base, add it with `reports.add` and don't lock, settle or save that base. Adding a report takes no lock on its base, so it fits anywhere in the lock order.

**Player actions.** A request may arrive twice, so every route that changes something for a player saves the request's `Idempotency-Key` in the transaction that makes the change. `action-keys.ts` in `api` asks for the key on every such route, and lists the few that take none. The service does the rest with one call to `PlayerActions` (or to `BaseCommandRunner`, which uses it) in place of `unitOfWork.run`:

- `runForBase` when the answer is the caller's base. Nothing but the key is saved, and a repeat reads the base as it is now.
- `runForResult` for any other answer. It is saved, and a repeat returns it as it was. It can't hold a `BaseView` or a `Date`, which the compiler checks. Return only what the client needs, because it is kept for 24 hours.
- `run` when neither fits: the work says what to save, and a second function answers a repeat from that.

An action has one unit of work. Starting another one inside such a route fails before it changes anything, also one that only reads. A refused action saves nothing, so never commit a change and then throw. `otherWork` is for reads, background work and the routes without a key.

**Lock order.** Under the shared work lock, a player's action saves its key first, so a second copy waits there and holds nothing else. Then take the alliance row if needed, then lock all affected base rows in ascending id order (`bases.lockByIds`). Lock the whole set before loading or settling those bases, and read the effective write time after locking. If discovery depends on a mutable set, read it to plan the locks, re-read it after locking, and if it changed throw `RetryWork`, which runs the whole unit of work again in a fresh transaction. Pruning and receipt refunds keep the exclusive work lock, except for deleting old reports and action keys, which no replay reads, and the ranks of leaderboards that a step of its own has closed. Every new request queues behind a wait for it, so pruning uses `tryAlone`, which gives up after about a second. Refunds use `runAlone`, which waits as long as any lock may take, because a refund should come before the ranking it changes.

`lockByIds` includes bases connected by unresolved scouts: either side can save the snapshot, and earlier scout facts can affect later intel through event rewards. Pass all affected base ids together, not one at a time. The unit of work retries if a dispatch adds a dependency while it waits for locks.

**Time limits.** `UnitOfWork` sets the limits of every transaction, so all work on the database goes through it. `run` has the ordinary ones. `runLong`, `runAlone` and `tryAlone` may keep a transaction open longer, and one query may take all of that time, for maintenance and for finalising an event only. What the work is decides, not who started it: a leaderboard read that finalises a window uses `runLong`. The limits on one lock and an idle transaction are the same for all. Postgres enforces the limits; `pg-transaction.ts` destroys a connection that still hasn't answered 5 seconds after its transaction's limit. Migrations, and the check of the content pack at boot, run on a connection of their own without limits, one server at a time (`takeBootTurn`). The [variables and defaults](getting-started.md#setup) are in getting started. Let `SERVER_BUSY` and lost connections pass through: a loop that retries must retry only the outcome it knows, and never a failed commit. The client sends such a request again with the same key.

**Connections.** A unit of work holds one connection until it ends. Never start one inside another, and don't wait for anything but the database inside one: with every connection taken, requests that each want a second one wait for each other. All background work of a server together uses one connection at a time, so the rest of the pool is always left for requests. (An operator's `POST /maintenance/prune` counts as a request.) A loop runs its units of work one after another, and a new loop shares that one connection with the others. It also stops with the server: check the `stopping` signal before each unit of work, and let the `onClose` hook in `app.ts` wait for the one in progress before it closes the pool.

**Migrations.** Drizzle only runs migrations newer than the last one a database ran, so an older one merged late is skipped. Generate a migration after rebasing on `main`, and merge branches that add one, one at a time. If another migration reaches `main` first, rebase, delete yours (the `.sql` file, its snapshot and its journal entry) and generate it again. Never edit timestamps or journal entries by hand, and never remove a migration that is on `main`. Run `pnpm check:migrations` before you push.

**Commits.** [Conventional Commits](https://www.conventionalcommits.org/) with the module as scope, subject at most 50 characters: `feat(core): ...`, `refactor(persistence): ...`. The body says why in a `Summary:` paragraph, then what in a `Changes:` bullet list. A footer, when there is one, links the work: `Implements <link>` for a feature or task, `Resolves <link>` for an issue or bug. Run `git config core.hooksPath .githooks` once per clone to have the subject checked.

**CI.** GitHub Actions checks newly introduced commit subjects with the same hook and runs formatting, type checks, lint (including warnings), the [migration check](getting-started.md#migrations), and the full test suite on every pull request and push to `main` or `next`, the branch that collects finished work until it is merged into `main`. Type-aware lint runs after the TypeScript build so workspace package declarations exist on a clean checkout. Do not merge a pull request until its checks pass.
