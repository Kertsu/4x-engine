# Using it from a game

A game repo depends on a released version of the engine and points it at its own pack:

```bash
CONTENT_PACK=./content/my-game pnpm --filter @4x-engine/bootstrap start
```

Give `pack.json` a new `version` with every patch, however small, then deploy it as a restart. A server refuses to boot when files changed and the version didn't, and it never goes back to an older pack: to undo a patch, deploy the old files under a new version. Each game has a database of its own, and it belongs to the `id` in the first `pack.json` it ran. [Pack identity and versions](content-pack/versioning.md) has the details.

Ids are forever, lists such as a building's levels only grow, and the start of the day stays: a server refuses to boot with a pack that breaks [these rules](content-pack/versioning.md#what-a-patch-may-not-change). Find out before the deploy, by checking every change to the pack in CI against the branch it goes into. With the engine built, and the game's repo checked out with its history:

```bash
git worktree add ../base "origin/$BASE_BRANCH"
pnpm -s --filter @4x-engine/bootstrap --fail-if-no-match pack:check ./content/my-game --against ../base/content/my-game
```

It fails when a server would not boot with the pack, and prints every id and number the change touches for the review. Keep `--fail-if-no-match`: without it, pnpm exits with 0 when it doesn't find the engine, such as in a wrong folder or with a submodule that isn't checked out, and CI passes without having checked anything. The base branch only knows the last pack, so before a deploy also check against the live database, which knows all of them, with `--database <url>` and a user who may only read. [Checking a pack](content-pack/versioning.md#checking-a-pack-before-a-deploy) has the details.

Clients get the pack from the servers and update it without a new app: they compare the `X-Pack-Hash` header of every answer with the pack they have, and download only the files that changed. Leave out of the pack's client view what players mustn't read, with `serverOnly` in `pack.json`; drop tables are always left out. [Serving the pack to clients](content-pack/versioning.md#serving-the-pack-to-clients) has the routes and the steps a client follows.

Apps send their platform and version in `X-Client-Platform` and `X-Client-Version`, and `minClientVersion` in `pack.json` refuses apps that are too old for the pack with `426 CLIENT_UPDATE_REQUIRED`. Raise it only once the stores have the update: [the oldest app version](content-pack/versioning.md#the-oldest-app-version) has the steps.

Engine fixes reach every game when the game upgrades its engine version, so nothing is copied between games.
