# Pack identity and versions

## pack.json

Every pack has a `pack.json`, which says what the pack is. Without it the server doesn't boot.

```json
{
    "id": "my-game",
    "version": "2026-12-16",
    "serverOnly": ["events.json"],
    "minClientVersion": { "ios": "1.4.0", "android": "1.4.0" }
}
```

| Field              | Meaning                                                                                                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | The game, a lowercase slug. It can never change on a database that has run the pack.                                                                                                            |
| `version`          | Any one line of text, [new for every change](#history-and-new-versions) to the pack. A date works well, with a suffix for a second patch on the same day.                                       |
| `serverOnly`       | Optional. Files [clients don't get](#serving-the-pack-to-clients), as paths inside the pack, such as `events/raid.json`. Each must be a file this pack has; `pack.json` itself can't be listed. |
| `minClientVersion` | Optional. The [oldest app version](#the-oldest-app-version) that may play, for any of `ios`, `android` and `web`: numbers with dots between them, as apps send theirs.                          |

[`drops.json`](drops.md) counts as listed in `serverOnly` whether it is or not, since it can hold chances that a pack hides, and so does every file of a `drops/` folder. The same goes for `shops.json` and a `shops/` folder, kept for rotating shops.

## A folder instead of one file

`buildings`, `units`, `encounters`, `research`, `items`, `roles`, `commanders`, `events`, `quests`, `store`, `products` and `drops` can each be a folder of files instead of one file, so a patch to one building changes one small file:

```
content/my-game/
  pack.json
  resources.json
  buildings/
    10-hall.json        one building: { "id": "hall", "levels": [...] }
    20-walls.json       several: [{ "id": "wall", ... }, { "id": "gate", ... }]
```

- Each file holds one entry or a list of entries, written as they are in the one file.
- The files are put together in the order of their names, and that is the order of the list, such as the order of offers in the store. Names are compared character by character, the same on every computer: digits before capitals before small letters, so `10.json` comes before `9.json`. Number them `010-`, `020-` to set the order.
- Names use letters, digits, `.`, `_` and `-`, and end in `.json`. Any other file, a folder inside, or no file at all stops the boot, so no entry is left out unnoticed. Hidden files, such as `.DS_Store`, are ignored.
- A kind that is both a file and a folder, or an id in two files, stops the boot with `PACK_DUPLICATE_KIND_SOURCE`.

Everywhere else these docs say `units.json`, a `units/` folder works too. The other files, such as `resources.json`, `map.json` and [`time.json`](time.md), can't be folders.

## Hashes

At boot the server works out a SHA-256 hash of every file, and one of the whole pack from the hashes and paths of its files, `pack.json` included. So any change that matters gives the pack another hash: a number, the order of a list, a new `version`, or an entry that moves to another file.

A hash covers what the JSON says, not how it is written. Key order, whitespace, line endings, and `1.0` or `1` make no difference, so reformatting a file or checking it out on another system keeps its hash. Text has to be exactly the same: an `é` stored as one character differs from an `é` stored as two.

The server also lists the ids each file defines. Ids in the lists of `base.json`, `map.json` and `profile.json` carry the name of their list, such as `spawns.north-camp`.

## History and new versions

Each game has a database of its own, and one pack is active in it: the one its servers run. The table `pack_versions` keeps every pack the database has run, with its version, hashes and ids. When a server boots, it checks its pack against that history, then makes it the active one:

| Pack in this database                                 | Result                                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Active already                                        | Boots. Nothing changes.                                                                          |
| A hash it never ran                                   | Boots and becomes active. A new hash always counts as newer, whatever its `version` says.        |
| A version it ran before, now with other files         | Refused with `PACK_VERSION_REUSED`, which lists the changed files. Give it a new `version`.      |
| Ran before the active one                             | Refused with `PACK_DOWNGRADE`.                                                                   |
| Ran after the active one (after an allowed downgrade) | Boots and becomes active again.                                                                  |
| Another `id` than the packs before                    | Refused with `PACK_ID_MISMATCH`: this is another game's pack or another game's database.         |
| A shorter list, or another start of the day           | Refused with `PACK_LIST_SHRUNK` or `PACK_TIME_CHANGED`, compared with the active pack.           |
| A pack that left out an id of any pack before         | Refused with `PACK_ID_REMOVED`; see [what a patch may not change](#what-a-patch-may-not-change). |

A refused boot leaves the history as it was, and the active pack stays active. Servers that start together take turns, so each is checked against what the one before it left, and the last one's pack is active. Servers that already run with another pack [stop taking requests](#deploying-a-new-pack) within a few seconds, and one that restarts with the old pack is refused.

Which pack is older depends on when the database first ran it, by the database's clock, never on the text of `version`. A pack this database has never run can't be recognised as old.

**Roll forward, not back.** To undo a patch, take the old files, give `pack.json` a new `version` and deploy that. For development, `PACK_ALLOW_DOWNGRADE=true` lets an older pack boot again. The other checks stay, so one that lacks an id of a newer pack also needs [`PACK_ALLOW_ID_REMOVAL=true`](#ids-are-forever), and one with a [shorter list](#lists-only-grow) can't boot at all, and the server refuses the variable with `NODE_ENV=production`, so set that on every production server.

While you work on a pack locally, change `version` whenever you change a file, or start with an empty database.

## What a patch may not change

Bases keep the ids of what they own, run and have done, so a patch may add to a pack and change its numbers, but some things have to stay. A pack that breaks one of these rules stops the boot before it becomes active: the active pack stays, and the servers that run it go on. The message lists every place, one per line. The active pack itself can always boot again.

### Ids are forever

Every id that any pack of this database ever had must be in the new one, or the boot stops with `PACK_ID_REMOVED: <kind>.<id>`, such as `PACK_ID_REMOVED: units.archer` or `PACK_ID_REMOVED: map.spawns.north-camp`. It is compared with every earlier pack, not only the last one, so an id removed long ago counts too. An entry may move to another file of its kind, or from `units.json` into a `units/` folder.

To take something out of the game, [retire](#retiring-an-entry) it. Kinds that can't be retired, such as encounters, drop tables, map spawns and nodes, match formats, alliance ranks and titles, avatars and frames, keep their entries too: leave them in the pack.

While you work on a pack, `PACK_ALLOW_ID_REMOVAL=true` turns this rule off. A later pack without the id needs it again, since the history still has it. The server refuses the variable with `NODE_ENV=production`. A production database whose packs had already lost an id before the server checked this keeps booting its active pack, but its next pack needs the id back, retired where its kind can be.

### Lists only grow

Bases store their place in some lists as a number: a level, a slot, a step, a day. So these lists are append-only: a patch may change what their entries say and add entries at the end, but a list shorter than the active pack's stops the boot with `PACK_LIST_SHRUNK: <path> <old> → <new>`, such as `PACK_LIST_SHRUNK: buildings.hall.levels 10 → 8`:

- `levels` and [`slots`](building-slots.md) of a building. One without `slots` has one, so dropping the field counts as shrinking to one.
- `levels` of a research, and `steps` of a quest.
- `levels` and `stars` of a [commander](commanders.md#levels-and-stars). One without them has one of each, so dropping either field counts as shrinking to one.
- `levels` in `vip.json` and `days` in `signIn.json`. Without the file the list has no entries, so dropping the file is refused as well.

The server only compares lengths. Removing an entry from the middle and adding another at the end passes, but moves every entry after it. To restructure a list, give the entry a new id with the new list and [retire](#retiring-an-entry) the old one. No variable turns this rule off: while you work on a pack, start with an empty database instead.

### The start of the day stays

The settings of [`time.json`](time.md) can't change once a pack with them has been active. Another start of the day or week would pay a daily reward twice or skip a day. The boot stops with `PACK_TIME_CHANGED: time.<setting> <old> → <new>`. A setting that is left out counts as its default, so adding the file with the defaults is fine.

`PACK_ALLOW_TIME_CHANGE=true` turns this rule off for development. The server refuses it with `NODE_ENV=production`.

### A database from before these checks

The lengths and times of a pack are kept in `pack_versions` (`shape`) when it becomes active. A database whose active pack is from before that has none, so the first new pack isn't checked for shorter lists or another time; its ids are, since those were always kept. To have that first pack checked as well, upgrade the engine with the pack that is active already, and patch the pack after that: a server that boots the active pack fills in what is missing.

## Checking a pack before a deploy

`pack:check` tells whether a server would boot with a pack, by the same code as the boot, and what the pack changes. It writes nothing. Build the engine first (`pnpm build`), then run it from the folder the paths start in:

```bash
pnpm -s --filter @4x-engine/bootstrap --fail-if-no-match pack:check ./content/my-game
pnpm -s --filter @4x-engine/bootstrap --fail-if-no-match pack:check ./content/my-game --against ../released/content/my-game
pnpm -s --filter @4x-engine/bootstrap --fail-if-no-match pack:check ./content/my-game --database "$DATABASE_URL"
```

|                                            | Alone | `--against <previousPackDir>` | `--database <url>`                                            |
| ------------------------------------------ | ----- | ----------------------------- | ------------------------------------------------------------- |
| Everything the boot checks in the files    | yes   | yes                           | yes                                                           |
| `PACK_ID_MISMATCH`                         | no    | yes                           | yes                                                           |
| `PACK_VERSION_REUSED`, `PACK_ID_REMOVED`   | no    | against that one pack         | against every pack the database has run                       |
| `PACK_LIST_SHRUNK`, `PACK_TIME_CHANGED`    | no    | yes                           | yes, [once it has them](#a-database-from-before-these-checks) |
| `PACK_DOWNGRADE`                           | no    | no                            | yes                                                           |
| Files and ids added, removed and retired   | no    | yes                           | yes                                                           |
| Changed ids, fields and `minClientVersion` | no    | yes                           | only the changed files                                        |

The report ends with what it couldn't check, then with the verdict. A changed field has its path with its old and new value, such as `buildings.hall.levels[9].cost.food 50000 → 40000`. Ids are compared by kind, so an entry that only moved to another file shows up under the files and nowhere else. The values of hidden files are printed too, so mind who can read the output.

- `--json` prints the report as JSON, with every value in full: `{ boots, pack, comparedWith, violations: [{ code, message }], changes, notChecked }`.
- It exits with 0 when a server would boot with the pack, 1 when it wouldn't, and 2 when it couldn't check, such as for a folder or database it can't read, or a previous pack that this engine doesn't take.
- It ignores the `PACK_ALLOW_…` variables, and checks as a production server does.

`--database` opens one connection, takes no lock a server waits for, and needs only a user who may read one table: `grant select on pack_versions to <user>`. Without `-s`, pnpm prints the whole command first, with the password in the URL; the report itself never has any part of the URL, and a URL given in place of a folder is refused without being printed. Without `--fail-if-no-match`, pnpm exits with 0 when it doesn't find the engine, as if the check had passed.

## Deploying a new pack

A new pack goes live when a server boots with it: once it has passed every check and listens for players, it becomes the active pack, in one step. Until then the new server takes no player (`503 SERVER_STARTING`, and `GET /ready` fails), and the servers with the old pack go on as before. If the new one is refused, or can't listen, such as when its port is taken, or its [clock is wrong](../getting-started.md#wrong-clock), it exits and they never notice.

If the new server fails after its pack became active, the old ones stay outdated, and players get no answer. Start a server with the new pack again. To go back to the old content instead, deploy the old files with a new `version` (see [roll forward](#history-and-new-versions)).

Every server checks every `PACK_ACTIVE_CHECK_SECONDS` (default 5) whether its pack is still the active one. One that finds another pack active is outdated, for good:

- It answers every request with `503 PACK_OUTDATED` and `Retry-After: 1`, before it does anything. The player's app waits a second and sends the request again, with the same `Idempotency-Key`, and a server with the new pack runs it. Nothing ran twice and nothing is half done: what the old server had started, it finishes first, within the [time limits](../getting-started.md#outdated-server) of the database.
- It closes its [live sockets](../live-updates.md#closing) with 1012, and gives no tickets for new ones. The apps connect again, and reach a server with the new pack once the host sends them there.
- `GET /ready` fails, so the host stops sending players to it. `GET /health` still works.
- Its maintenance, event freezing and other background work stop after the step they are in, so an old pack never works on what the new one is in charge of.
- It stays like that until it is stopped, even if its pack becomes the active one again. Stop it then; it would only be refused if it booted again with its old pack.

### Recreate or rolling

There are two ways to deploy, and the host you run on usually lets you choose.

**Recreate** stops every old server, then starts the new ones. It is the simplest, and what we recommend for a small game: one server, or a few. Players get no answer for the moment the game is down, usually some seconds, and their app tries again. No old and new server ever answer side by side.

**Rolling** starts a new server while the old ones still run, and stops the old ones once the new one is ready. There is no moment without a server. But as soon as the new server has booted, the old ones refuse everything with `PACK_OUTDATED` until the host stops them, so players whose requests still reach an old server wait a second and try again, for as long as the host takes to notice that the server isn't ready. Keep that short: let the host check `GET /ready` every few seconds. A player may also get the new pack's [header](#serving-the-pack-to-clients) from one answer and the old one's from the next; the app [handles that](#how-a-client-updates).

What players see is the same with both: a short wait, then the new pack, downloaded by the app the first time an answer names it. Nobody has to sign in again.

### Health checks of the host

Most hosts, such as a container platform or a load balancer, ask two questions. Set them up like this:

| The host asks                               | Route         | Answer                                                                                                                                                                                              |
| ------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Should this server get players? (readiness) | `GET /ready`  | 200 yes. 503 no: it is still starting, its pack is outdated, its [clock is wrong](../getting-started.md#wrong-clock), or it is stopping. Check every 2 to 5 seconds, and take it out after one 503. |
| Is this process still alive? (liveness)     | `GET /health` | 200 as long as the process runs. Restart the server only after several failed checks in a row.                                                                                                      |

Don't use `GET /ready` to decide when to restart a server: an outdated one would boot with its old pack again and be refused, and one whose clock is wrong wouldn't boot at all. Both routes need no session, answer without the database, and say nothing else about the server. More is in [getting started](../getting-started.md#health-checks).

## Changed numbers in a live game

A new pack takes effect when the servers restart with it.

- **What was started or paid keeps its terms.** A running build, training or research job keeps its end time, a march that has left keeps its arrival time, and an [invite to an alliance](alliances.md#invites) keeps its end and its rank. Nothing is refunded or charged again.
- **A running event window keeps its rules.** It goes on scoring, paying tiers and freezing its rankings by the template's rules as they were when it first scored; the next window gets the new ones. Its times follow the new pack. See [rules frozen per window](events.md#rules-frozen-per-window).
- **What runs on by itself uses the new numbers at once**: production, storage caps, the effects of levels, and unit stats, shields and hospitals in fights that aren't worked out yet. An attack is worked out when it lands, for every side at once, so a patch between two reads never gives them different results. That includes the time before the patch: production is only worked out when a base is next read, so everything since then is counted at the new rates. A base last settled 8 hours before a patch that doubles a mine gets those 8 hours doubled too.

## Patch early, gate by time

There is no scheduled activation: a pack goes live when it is deployed. To launch something at a set time, deploy it days before with an `availableFrom` on it. Store offers, [products](receipts.md#not-yet-available) and [quests](quests.md#not-yet-available) take one; other kinds can't wait yet. Until that instant, by the server's clock, the entry hasn't started: players can't see it in their lists or start it, while the rest of the pack may already name it, such as a quest's `after` or an event rule that counts its claims. From the instant itself on, it works like any other entry, and nothing runs or is deployed then.

| Kind                    | Before `availableFrom`                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| [Store offer](store.md) | Listed with `available: false`; buying it is refused with `OFFER_UNAVAILABLE`.                               |
| [Product](receipts.md)  | Left out of the catalog; reserving it is refused with `OFFER_UNAVAILABLE`. A verified receipt for it grants. |
| [Quest](quests.md)      | Left out of the list; it gains no progress, and claiming is refused with `QUEST_UNAVAILABLE`.                |

- Write the instant as an ISO time with its zone: `"2026-03-01T00:00:00Z"` or `"2026-03-01T09:00:00+09:00"`. A time without a zone, or one that doesn't exist, stops the boot.
- The server's clock decides, as everywhere else; actions read it after the base's lock. Servers whose clocks differ a little may disagree for as long as they differ.
- Clients get `availableFrom` in the [served files](#serving-the-pack-to-clients) as the pack writes it, so an app can show a countdown. An entry that must stay secret until then stays out of the pack until then, or its whole file goes in `serverOnly`.

## Retiring an entry

Ids are forever, so an entry the game no longer wants is retired, not deleted: give it `"retired": true`. Resources, buildings, units, research, items, store offers, products, quests, events, roles and [commanders](commanders.md) can be retired. The rule is: **nothing new starts with it; what players own, run or have earned of it keeps working.** Keep its numbers right: they still apply to what players have of it.

Live content may not depend on retired content. The boot stops with `PACK_RETIRED_REFERENCE` when an entry that isn't retired names a retired one in any of these places, and the message lists each as `<from> → <retired id>`, such as `units.archer.trainedIn → buildings.range`:

- **Grants:** the rewards of store offers, products, quest steps, event tiers and rank rewards, sign-in days, VIP daily rewards, alliance ranks and titles, encounters, and the entries of a drop table that a live item rolls on; the resources an item gives; the commander an item unlocks, and the `duplicateItems` of a commander; the resource of a map node.
- **Costs:** building, research and unit costs and item costs, the items a commander is [synthesized](commanders.md) from, what its [stars](commanders.md#levels-and-stars) cost, the currency of a store offer, scouting, renaming a base and changing an alliance's tag.
- **Production:** what a building level produces or uses up.
- **Training:** the building a unit trains in.
- **`requires`:** of building levels and slots, units, research, events, quests and their `reach` steps, store offers, products and chat, and a quest's `after`. An `anyOf` counts only when every option is retired.
- **Starting:** a retired resource with `starting` above 0, and a retired building with a `startingLevel`, since every new base would get them.
- **Beginner protection:** the building whose level [ends it](attacking-bases.md#beginner-protection), since no new base could reach that level.
- **Quest goals:** a count step of a live quest whose `where` keeps only retired ids for an attribute that names them, such as `{ "unitId": "recruit" }` of a retired unit. No base could finish it, and quests `after` it would stay locked for good. A list with one live id is fine.

A retired entry may name other retired entries, so a whole set can be retired together: a retired unit that trains in a retired building, or a retired store offer that sells a retired item.

What retiring does, by kind:

| Kind        | Nothing new                                                                                   | Keeps working                                                                                                                         |
| ----------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Resource    | Nothing live grants, costs or produces it; no base starts with it.                            | Balances and debt, and spending them.                                                                                                 |
| Building    | No new slot built, no instance upgraded (`RETIRED`); no base starts with it.                  | Built levels and what they give, also towards `requires`; a queued upgrade finishes.                                                  |
| Unit        | No training (`RETIRED`).                                                                      | Units already trained, and a job already training.                                                                                    |
| Research    | No level starts (`RETIRED`).                                                                  | Finished levels and what they give, also towards `requires`; a running level finishes.                                                |
| Item        | Nothing live grants it or costs it.                                                           | Stacks, and using them; perks already running.                                                                                        |
| Store offer | Left out of the store; can't be bought (`OFFER_UNAVAILABLE`).                                 | What bases bought, and their counts towards its limit.                                                                                |
| Product     | Left out of the catalog; can't be reserved (`OFFER_UNAVAILABLE`).                             | A verified receipt for it still grants.                                                                                               |
| Quest       | Counts no facts that occur from its retirement on; left out of the quest list.                | A step reached and not claimed is listed and can be claimed, a reach step only in a quest that never resets; resets still deliver it. |
| Event       | No window or schedule made with it (`RETIRED`); no window that starts from its retirement on. | A window that started before its retirement runs to its end, ranks and pays.                                                          |
| Role        | Can't be picked (`RETIRED`).                                                                  | Bases that hold it keep it and what it gives.                                                                                         |
| Commander   | Nothing live unlocks it; it can't be synthesized (`RETIRED`).                                 | Bases that own it keep it, and items that unlock it still work.                                                                       |

A quest listed for its step, and an event window of a retired template, carry `retired: true` ([events](events.md#retired-templates)). The [base view](../getting-started.md#api) lists what a base holds of retired resources, buildings, units, research, items, roles and commanders in `retired`, by kind, so a client can mark them. Clients get the pack's files as they are, `"retired": true` included, so they know every retired entry from the pack too.

### When it was retired

The server keeps the moment each entry was retired: when the first pack that retires it became the active one, by the database's clock. It is saved with that pack in `pack_versions` (`retired_at`), and a later pack that still retires the entry keeps it, so every server and every later version uses the same moment. A pack that has the entry live again drops it, and retiring it once more starts a new moment. A pack that becomes active again, such as after an [allowed downgrade](#history-and-new-versions), keeps the moments of the active pack for what both retire. Two servers that boot at once take turns, so they agree. A pack can't set this time itself.

What was earned before that moment still counts: a quest counts the facts that occurred before it, and an event window that started before it runs to its end ([quests](quests.md#progress-and-claims), [events](events.md#retired-templates)). Servers that still run an older pack go on as before until they [stop taking requests](#deploying-a-new-pack).

Making an entry live again drops its time, so the rules forget what its retirement held back. Bases that settle only after that can then earn, in [event windows](events.md#retired-templates) and [quests](quests.md#progress-and-claims) of that time, what bases that settled earlier couldn't. Nobody loses anything by it. An operator who wants a clean return gives the entry a new id instead, and leaves the old one retired.

## Serving the pack to clients

Each server sends clients the pack it runs, so a patch reaches players without a new app. Clients get every file but the hidden ones: those in `serverOnly`, `drops` and `shops`. They read those through their own routes, such as [`GET /drops/:dropId`](drops.md#chances).

- `GET /content/manifest`, for a signed-in player, describes the pack: `{ id, version, hash, files }`. `files` gives the key of each file a client gets, by its path: `{ "pack.json": "<key>", "buildings/hall.json": "<key>" }`.
- `GET /content/files/<key>` is that file. Anyone may read it, without a session and without a [limit per account](rate-limits.md#what-they-mean): every player gets it anyway, and so caches and CDNs in between can keep it. The same key always gets the same bytes, so the answer may be kept for good (`Cache-Control: public, max-age=31536000, immutable`). A key this server doesn't serve gets `404 UNKNOWN_PACK_FILE`, which no cache keeps.
- Every answer of the API that no cache may keep has the header `X-Pack-Hash`, the manifest's `hash`, and `Cache-Control: no-store`: an error, an unknown route and a server that stops too. A file has neither, since caches keep it, and an old one would carry the hash of an older pack. Answers Node gives before the server sees a request also have neither: to one that isn't HTTP or has an unknown method (400), and to headers over 16 KB (431).

A file's key is the SHA-256, in hex, of the bytes a client gets once it has decompressed them. These are the file's JSON as the [hash](#hashes) sees it: no whitespace, keys sorted, and numbers and characters written one way. So the key of a file is also its hash in `pack_versions` (but for `pack.json`, below), and a client can check what it downloaded. Text keeps every character as written: `é` stays `é`, also where the file wrote `\u00e9`. A number is written the shortest way: `1.0e2` becomes `100`.

Clients get `pack.json` with only `id`, `version` and `minClientVersion`, so they don't learn which files they don't get.

The `hash` clients see covers only the files they get, by their paths and keys. It changes exactly when one of those changes, and a patch that changes only hidden files leaves it as it was. The pack's own hash covers hidden files too, so a player could use it to try every likely weight of a drop table until the hash matched. That is why clients never see it.

Each file is sent compressed with Brotli or gzip, whichever the client's `Accept-Encoding` prefers, and as it is to a client that accepts neither. The server compresses every file once when it boots.

### How a client updates

1. Keep the manifest of the pack you have, and its files, by key.
2. Compare `X-Pack-Hash` with the manifest's `hash`, on every answer with `Cache-Control: no-store`: only those have it, and only there is it the hash of the server that answered. Never on a file's answer, which may come from a cache. Go on while they are the same.
3. When they differ, get `GET /content/manifest`.
4. Download every file whose key isn't one you have. Check that the SHA-256 of what you got is its key; if not, download it again. Files whose key you have are the same, whatever their path.
5. Once you have all of them, use the new manifest and its files together, all at once, and keep them. Drop the files no manifest you keep names.
6. If something failed on the way, keep the pack you had and try again later; never use a mix.

During a deploy, servers with the old pack and servers with the new one answer side by side, each with its own pack: its header, its manifest and its files. So a client may get the header from one server, the manifest from another, and a `404 UNKNOWN_PACK_FILE` for a file the server it asks doesn't run. That isn't an error. Keep the pack you have, wait a second, and start again at step 3. The manifest you then get can be older than the header you saw; use it anyway, since it is a whole pack. The next header from a server with another pack starts the update again, until the deploy is over.

## The oldest app version

`minClientVersion` in `pack.json` sets the oldest app that may play, for each platform that has one. An app says which one it is in two headers, on every request:

- `X-Client-Platform`: `ios`, `android`, `web` or `other`, in any case.
- `X-Client-Version`: numbers with dots between them, such as `1.4.0`, at most 32 characters. What comes after a `+` is build metadata, which counts for nothing: `1.4.0+321` is `1.4.0`.

Versions are compared number by number, as numbers: `1.10.0` is newer than `1.9.9`, and a missing number counts as 0, so `1.4` is `1.4.0`. A version may have any count of numbers, and numbers of any length. The floors in `pack.json` follow the same rule, and one that isn't a version by it stops the boot.

An app older than the floor of its platform gets `426 CLIENT_UPDATE_REQUIRED` with `{ platform, minVersion }`, `minVersion` as `pack.json` writes it. It shows the player that they must update; the store link and the text are the app's own. Sending the request again doesn't help.

This keeps old apps from misreading a new pack. It isn't security: anyone can send any version. A request goes on as usual without the headers, or with a value the server can't read: `v1.4`, `1.4.0-beta`, an empty one, one longer than 32 characters, a header sent twice, an unknown platform. So does `other`, and every platform the pack sets no floor for.

These routes take any app, however old:

| Route                                                                       | Why                                                                                                                                                     |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /content/manifest`, `GET /content/files/:hash`                         | An old app can read the floor in the pack's `pack.json`. The answer of a file is the same for everyone and kept by caches, which don't tell apps apart. |
| `POST /auth/refresh`, `POST /auth/logout`, `POST /auth/sign-out-everywhere` | A player keeps their session until they have updated, and can always end it.                                                                            |
| `POST /bases/:id/receipts`                                                  | A player who paid gets what they paid for.                                                                                                              |
| `POST /accounts/me/deletion`                                                | A player can always ask for their account to be [deleted](accounts.md#deleting-an-account). Taking it back needs signing in, so an app new enough.      |
| `GET /health`, `GET /ready`                                                 | They are for the host, which is no app.                                                                                                                 |
| `/admin/...`, `/maintenance/...`                                            | They are for operators, who use no app.                                                                                                                 |

Every other route checks the floor, a route added later too, and so does a URL that is no route at all. The server goes by the route it matched, not by the text of the URL: `/auth/refresh/` and `/AUTH/refresh` match no route, so they are checked. `POST /accounts`, `POST /auth/sign-in`, `POST /auth/link` and `DELETE /auth/identities/:provider` are checked as well: a player starts and signs in on an app that is new enough.

The check comes before anything else but the refusals of a server that is starting or [outdated](#deploying-a-new-pack), or whose [clock is wrong](../getting-started.md#wrong-clock), so the answers come in this order:

1. `503 SERVER_STARTING`, `503 PACK_OUTDATED` or `503 CLOCK_WRONG`: the server isn't taking requests yet, its pack is outdated, or its clock is wrong. An outdated server says so also when its clock is wrong. The app tries again, and a server that takes requests decides by its pack's floor, which may be another one.
2. `426 CLIENT_UPDATE_REQUIRED`, also without a session and for a URL that is no route.
3. `429 RATE_LIMITED`, when the account or the address is over its [budget](rate-limits.md) on a route that counts. The refusals above take nothing from the budget.
4. Everything else: `401` without a session, `404` for a URL that is no route, `400` for a body the server can't read, and the answers of the route.

The check reads nothing from the database, nor the body, and saves nothing, also not the request's `Idempotency-Key`. So once the player has updated, the app can send the same request with the same key, and it runs.

### Raising the floor

Raise a floor only once every player can get the app it asks for, or players are locked out until their store has it:

1. Release the new app version. Make sure it sends both headers.
2. Wait until it is out to everyone in every store of that platform: after the review, and after a staged rollout reached all players. Stores of other countries or of other devices may be later.
3. Then deploy a pack whose `minClientVersion` names that version, for that platform only. Each platform has its own floor, so raise `android` when Google Play has the update, and `ios` when the App Store has it. A `web` app updates when it is loaded again, so its floor can follow as soon as the new one is served.

Apps get `pack.json` with the pack, `minClientVersion` included, so an app can see a floor above its own version before it is refused, and ask the player to update.

During a rolling deploy, servers with the old pack and servers with the new one answer side by side, each with its own pack's floor. An app between the two floors can get a `426` from one server and an answer from the next. Once it got `CLIENT_UPDATE_REQUIRED`, the app shows that the player must update and stays there, until the app is started again: a later answer from an old server doesn't make it new enough. The old servers stop taking requests within seconds anyway.

### Browsers

The server does nothing about CORS today: it sends no `Access-Control-*` header and answers no preflight `OPTIONS` request. A browser only sends `X-Client-Platform` and `X-Client-Version` to another origin after a preflight, and lets a page of another origin read neither an answer, a `426` included, nor its `X-Pack-Hash`. So a web app works only when its page and the API have the same origin, such as behind one proxy, or when something in front of the server answers CORS for it.
