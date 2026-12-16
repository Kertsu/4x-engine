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

| Field              | Meaning                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | The game, a lowercase slug. It never changes.                                                                                                                                         |
| `version`          | Any one line of text. A date works well, with a suffix for a second patch on the same day.                                                                                            |
| `serverOnly`       | Optional. Files clients must not see, as paths inside the pack. Each must be a file this pack has; `pack.json` itself can't be listed.                                                |
| `minClientVersion` | Optional. The oldest app version that understands the pack, for any of `ios`, `android` and `web`: numbers with dots between them. The server only reads it; nothing enforces it yet. |

`serverOnly` is also only read for now: the server doesn't send any pack file to clients yet.
