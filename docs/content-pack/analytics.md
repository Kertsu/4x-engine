# Analytics

The engine writes a stream of raw events to the table `analytics_events`, for operators to measure retention, funnels, the economy and spending downstream: with SQL on the table, in a warehouse or at a vendor. It computes no metrics itself. Packs can't add kinds of their own.

## The table

Each row is one event, only ever added:

| Column            | Meaning                                                                                                                                                                                                                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`              | A UUID v7, made by the server that writes the row. Ids sort roughly by when they were made. Downstream copies deduplicate on it.                                                                                                                                                                               |
| `seq`             | A number that rises with every row inserted. See [Order](#order) for what it promises.                                                                                                                                                                                                                         |
| `kind`            | One of the [kinds](#kinds) below.                                                                                                                                                                                                                                                                              |
| `occurred_at`     | When it happened in game time: when a fact landed, which can be long before the row is written, or when an account or base was made.                                                                                                                                                                           |
| `recorded_at`     | When the transaction that wrote the row started, by the database's clock.                                                                                                                                                                                                                                      |
| `account_id`      | The account.                                                                                                                                                                                                                                                                                                   |
| `base_id`         | The base, or null for `account.created`.                                                                                                                                                                                                                                                                       |
| `world_id`        | The base's [home world](worlds.md#home-world), or null for `account.created`.                                                                                                                                                                                                                                  |
| `alliance_id`     | The alliance the base was in at `occurred_at`, not the one it is in when the row is written; null for none.                                                                                                                                                                                                    |
| `pack_version`    | The `version` in [`pack.json`](versioning.md) of the pack the writing server runs. A database never runs two packs with the same version and other files, so it names one exact pack there, and it reads well; join `pack_versions` on it for the hash. The `id` would be the same on every row of a database. |
| `play_session_id` | Always null for now. Play sessions will fill it.                                                                                                                                                                                                                                                               |
| `attributes`      | A JSON object with the kind's exported attributes.                                                                                                                                                                                                                                                             |

The table has no foreign keys: writing a row never waits for or locks an account, base or alliance, and rows outlive what they describe. Indexes: `(kind, occurred_at)`, `(account_id, occurred_at)` and `seq`.

## Kinds

Every [fact](events.md#facts) is also an analytics event of the same kind, with the attributes the engine lets out:

| Kind                                               | Attributes                                                           |
| -------------------------------------------------- | -------------------------------------------------------------------- |
| `base.renamed`                                     | none: the old and new names stay in the engine                       |
| `alliance.tagChanged`                              | none: the old and new tags stay in the engine                        |
| every other fact kind, such as `building.upgraded` | all of the fact's attributes, as [events](events.md#facts) list them |

Only analytics records these, and no event or quest can score them:

| Kind              | Written                                                           | Attributes |
| ----------------- | ----------------------------------------------------------------- | ---------- |
| `account.created` | when an account is made, with its id                              | none       |
| `base.founded`    | when a base is founded, at its founding time, with its home world | none       |

The list of what each fact exports is `FACT_EXPORTS` in core. The engine doesn't compile while a fact kind or attribute is missing there, or while it names an attribute a fact doesn't have, so a new attribute is never exported by accident: only those marked `"export"` reach a row.

## No personal data

Rows carry ids, pack ids, numbers and times, never text a player writes: no account, base or alliance names, tags, mottos, descriptions, announcements, chat messages or device labels. No email, IP address or device id is written, no session id, access or refresh token or hash of one, and no store transaction id: a `receipt.granted` row has the provider, the product and the amounts, not the receipt.

## Exactly once

A fact is written once, in the transaction that saves its base, when that transaction commits:

- A settle collects the facts it records on the base. The save of the base writes them, with one statement, and only if it has any: a save without facts sends nothing more. A base loads with none.
- A read that settles a base without saving it, such as `GET /bases/:id` or the settle of an attack's target, writes nothing. The facts are recorded again by the settle that is saved, since the saved base has not moved past them. Some reads do save: `GET /bases/:id/quests` saves the quests it delivers, and writes the facts with them.
- Whoever saves a base writes its facts: its owner, another player's action that settles and saves it, or maintenance, which settles bases that wait on old marches and refunds.
- An action that fails, a transaction that is rolled back or tried again (`RetryWork`), and a repeated request with the same [`Idempotency-Key`](../getting-started.md#sending-a-request-twice) write no rows. Two servers that save the same base wait for each other's row lock, and the second settles from the first one's save.

`account.created` is written in the transaction that makes the account and its first session, by [signing in](accounts.md#signing-in) with a new identity or by `POST /accounts`, and `base.founded` in the one that founds the base. Of two sign-ins at once that would create an account with the same identity, only the one that does writes it.

## Order

`seq` is given out when a row is inserted, and rows of one statement get it in their order. Rows commit in another order: a transaction that started earlier can commit a lower `seq` after a later one has committed a higher one, and a rolled-back transaction leaves gaps. So reading "everything above the last `seq` I saw" can miss rows. A reader must stay behind the rows that may still commit: by a lag, or below the oldest transaction still running.

`seq` doesn't follow `occurred_at` either: a fact lands at its game time and is written when its base is next saved, which can be weeks later.

## Settings

| Variable                   | Default | Effect                                                                                                                                                                                    |
| -------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANALYTICS_ENABLED`        | `true`  | `false` writes no rows and sends no statement for them. Anything but `true` or `false` stops the boot.                                                                                    |
| `ANALYTICS_DISABLED_KINDS` | none    | Kinds never written, separated by commas. Spaces around a kind and empty entries are ignored. A kind the engine doesn't record stops the boot, so a typo never leaves a kind switched on. |

## Size

Nothing is deleted yet. A row takes about 440 bytes with its indexes. An active player records about 50 to 150 facts a day: finished jobs, marches coming home (one row per resource gathered), uses, purchases and claims. At 100 rows that is about 44 KB a player a day, or about 440 MB a day and 13 GB a month for 10,000 daily players.
