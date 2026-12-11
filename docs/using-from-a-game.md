# Using it from a game

A game repo depends on a released version of the engine and points it at its own pack:

```bash
CONTENT_PACK=./content/my-game pnpm --filter @4x-engine/bootstrap start
```

Engine fixes reach every game when the game upgrades its engine version, so nothing is copied between games.
