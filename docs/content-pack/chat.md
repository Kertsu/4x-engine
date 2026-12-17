# Chat

Optional `chat.json` opens chat channels. Without it there is no chat, and each kind of channel the file doesn't list stays closed.

```json
{
    "world": { "maxLength": 300, "postIntervalSeconds": 10 },
    "alliance": { "keep": 1000, "requires": { "levels": [{ "buildingId": "hall", "level": 3 }] } }
}
```

| Kind       | The channel                                           |
| ---------- | ----------------------------------------------------- |
| `world`    | One per world, for every base whose home world it is. |
| `alliance` | One per alliance, for its members of the moment.      |

Each kind takes the same settings, all optional:

| Setting               | Meaning                                                                                                                             | Default                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `maxLength`           | The longest message, in code points (an emoji made of several, such as a flag, counts each of them). At most 2000.                  | 500                                 |
| `postIntervalSeconds` | How long a base waits after its post before it posts again in the same channel. 0 lets it post at once.                             | 0                                   |
| `keep`                | How many of a channel's newest messages it keeps. At most 5000.                                                                     | 200 for `world`, 500 for `alliance` |
| `requires`            | What a base needs to post, as for a [store offer](store.md): building or research `levels` and a `vipLevel`. Reading needs nothing. | nothing                             |

Any other key, here or at the top, stops the boot. Later kinds (`direct`, `match`) and settings (`filter`, an alliance's `systemMessages`) will join the file.

`chat.json` counts towards the pack's [version](versioning.md): change it, and the pack needs a new `version`.
