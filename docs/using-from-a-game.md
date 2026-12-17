# Using it from a game

A game repo depends on a released version of the engine and points it at its own pack:

```bash
CONTENT_PACK=./content/my-game pnpm --filter @4x-engine/bootstrap start
```

Give `pack.json` a new `version` with every patch, however small, then deploy it as a restart. A server refuses to boot when files changed and the version didn't, and it never goes back to an older pack: to undo a patch, deploy the old files under a new version. Each game has a database of its own, and it belongs to the `id` in the first `pack.json` it ran. [Pack identity and versions](content-pack/versioning.md) has the details.

Clients get the pack from the servers and update it without a new app: they compare the `X-Pack-Hash` header of every answer with the pack they have, and download only the files that changed. Leave out of the pack's client view what players mustn't read, with `serverOnly` in `pack.json`; drop tables are always left out. [Serving the pack to clients](content-pack/versioning.md#serving-the-pack-to-clients) has the routes and the steps a client follows.

Apps send their platform and version in `X-Client-Platform` and `X-Client-Version`, and `minClientVersion` in `pack.json` refuses apps that are too old for the pack with `426 CLIENT_UPDATE_REQUIRED`. Raise it only once the stores have the update: [the oldest app version](content-pack/versioning.md#the-oldest-app-version) has the steps.

Engine fixes reach every game when the game upgrades its engine version, so nothing is copied between games.
