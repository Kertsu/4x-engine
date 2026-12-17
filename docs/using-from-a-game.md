# Using it from a game

A game repo depends on a released version of the engine and points it at its own pack:

```bash
CONTENT_PACK=./content/my-game pnpm --filter @4x-engine/bootstrap start
```

Give `pack.json` a new `version` with every patch, however small, then deploy it as a restart. A server refuses to boot when files changed and the version didn't, and it never goes back to an older pack: to undo a patch, deploy the old files under a new version. Each game has a database of its own, and it belongs to the `id` in the first `pack.json` it ran. [Pack identity and versions](content-pack/versioning.md) has the details.

Engine fixes reach every game when the game upgrades its engine version, so nothing is copied between games.
