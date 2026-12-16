# Conventions

The layers above stay as they are; these keep the code inside them consistent.

**Layout.** Inside each module, code is grouped by feature, not by kind: `core/src/march/` holds the march model, its errors and its commands, and `api/src/march/` its routes and request schemas. One main type or one group of closely related functions per file, named after it in kebab-case (`pg-colony-repository.ts`, `colony-service.ts`). Each module's `index.ts` is the only entry point other modules import.

| Module        | Per feature                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`        | `<feature>.ts` (model and pure rules), `<feature>-errors.ts`, `<feature>-repository.ts` (the port), `<feature>-commands.ts` (settle, then change) |
| `persistence` | `repository/pg-<feature>-repository.ts`, `mapper/` for row conversions                                                                            |
| `application` | `<feature>-service.ts` (one class, one method per use case), `<feature>-view.ts`                                                                  |
| `api`         | `<feature>-routes.ts`, with the feature's request schemas named `<Action>Request` / `<Thing>Params`                                               |

**Naming.** Names are spelled out: `colony`, `march`, `resourceId`, `repositories`, never `c`, `m`, `rid`, `r`. A `get*` function returns the thing or throws; a `find*` function returns it or null; a `require*` function returns nothing and throws when a rule is broken. Classes take what they use in the constructor as `private readonly` fields.

**Array types.** Use `Array<T>` for mutable arrays and `ReadonlyArray<T>` for readonly arrays.

**Errors.** Each feature declares its codes with `defineErrors` in its own `<feature>-errors.ts`. Every exported operation that can fail says in its doc comment which codes it throws and when ("Throws `QUEUE_BUSY` when every build queue is taken").

**Numbers.** No unexplained literals in rules: name the constant (`MAX_COMBAT_ROUNDS`, `KEPT_REPORTS`) and use the shared helpers in `core/src/shared/` for time (`addSeconds`, `MS_PER_HOUR`), percents (`percentOf`, `withBonus`) and amounts.

**Functions.** A function with more than a few optional inputs takes them as one options object (see `settle`'s `SettleInputs`). Blank lines separate a function's steps: load, check, change, save.

**Lock order.** Under the shared work lock, take the alliance row first if needed, then lock all affected colony rows in ascending id order (`colonies.lockByIds`). Lock the whole set before loading or settling those colonies, and read the effective write time after locking. If discovery depends on a mutable set, read it to plan the locks, re-read it after locking, and retry in a fresh transaction if it changed. Pruning and receipt refunds keep the exclusive work lock.

`lockByIds` includes colonies connected by unresolved scouts: either side can save the snapshot, and earlier scout facts can affect later intel through event rewards. Pass all affected colony ids together, not one at a time. The unit of work retries if a dispatch adds a dependency while it waits for locks.

**Commits.** [Conventional Commits](https://www.conventionalcommits.org/) with the module as scope, subject at most 50 characters: `feat(core): ...`, `refactor(persistence): ...`. The body says why in a `Summary:` paragraph, then what in a `Changes:` bullet list. A footer, when there is one, links the work: `Implements <link>` for a feature or task, `Resolves <link>` for an issue or bug. Run `git config core.hooksPath .githooks` once per clone to have the subject checked.

**CI.** GitHub Actions checks newly introduced commit subjects with the same hook and runs formatting, type checks, lint (including warnings), and the full test suite on every pull request and push to `main`. Type-aware lint runs after the TypeScript build so workspace package declarations exist on a clean checkout. Do not merge a pull request until its checks pass.
