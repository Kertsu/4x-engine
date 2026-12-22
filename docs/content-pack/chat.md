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
| `postIntervalSeconds` | How long a base waits after its post before it posts again in the same channel. 0 lets it post at once.                             | 5                                   |
| `keep`                | How many of a channel's newest messages it keeps. At most 5000.                                                                     | 200 for `world`, 500 for `alliance` |
| `requires`            | What a base needs to post, as for a [store offer](store.md): building or research `levels` and a `vipLevel`. Reading needs nothing. | nothing                             |

Any other key, here or at the top, stops the boot. Later kinds (`direct`, `match`) and settings (`filter`, an alliance's `systemMessages`) will join the file.

`chat.json` counts towards the pack's [version](versioning.md): change it, and the pack needs a new `version`. A default counts only through what the file says: the [hash](versioning.md#hashes) is of the JSON, not of the settings it gives. So a pack that leaves out `postIntervalSeconds` let bases post at once until the default became 5 seconds (#327), and makes them wait 5 seconds since, with the same hash: a database that ran it boots it as before.

## Channels

A base always chats in the channel of its home world, also while its map is another world's, and in the one of its alliance while it is a member. Who may read and post is worked out from the state of the moment, nothing is subscribed: a base that leaves or is kicked can't read or post there from that moment, and one that joins reads the whole history the channel keeps. The routes take the base's id and the kind; a base can't name another world's or alliance's channel.

A channel starts with its first post. A world's channel stays; an alliance's goes, with all of its messages, when the alliance is disbanded or its last member leaves. A new alliance, also one with the same name, starts a channel of its own.

## Posting

`POST /bases/:id/chat/:kind/messages` with `{ text }`. The text is trimmed, and refused with `INVALID_CHAT_TEXT` when nothing is left that shows: only white space, characters that are never drawn (a zero-width space, a Hangul filler) or control and format characters. A NUL, or half of a surrogate pair, is refused anywhere in it, since the database can't store either. More than `maxLength` code points is `CHAT_TEXT_TOO_LONG`. A base without what `requires` asks, counted as of now (an upgrade that has finished counts, also before the base is saved again), gets `CHAT_REQUIREMENTS_NOT_MET`.

A base that posted in the channel less than `postIntervalSeconds` ago gets `CHAT_RATE_LIMITED`, with the time it may post again. Each base's last post in each channel is kept apart from the messages, so the wait holds when the message itself is no longer kept, and two posts of one base at once, also on two servers, wait for each other: one gets through. The wait is timed with the clock of each server: from the time the server that took the last post had, to the time of the one that takes the next. A base waits only while the two times are less than the interval apart. So a server whose clock is off by a little shortens or lengthens the wait by that much. A last post timed further ahead than the interval doesn't hold the base back at first, but does once the clocks come within the interval of that time, before it and after it: a base whose last post went through a server a day ahead can wait up to twice the interval once, about a day later. With `postIntervalSeconds: 0` a base never waits.

A message's `postedAt` is the time of the server that took it. Servers' clocks may differ a little, so times can go back a little from one message to the next: `seq` is the order.

The message keeps its author as they were: `author` holds the name, avatar, frame and alliance tag of the moment it was posted, and `authorBaseId` leads to the base as it is now. Like any change a player asks for, a post needs an `Idempotency-Key`: sent again, it gets the first answer, also after the message is gone, and posts nothing.

## Reading

`GET /bases/:id/chat/:kind/messages?after=<seq>` answers `{ channel, messages, next, lastSeq }`:

- `channel` says which channel the page is of: `{ kind: "world", worldId }` or `{ kind: "alliance", allianceId }`. Every message, and the answer to a post, names its channel too. A seq counts within one channel only: when the channel is another than the one a client read before, such as after its base changed alliance, the client drops what it had and starts again without `after`.
- Every message has a `seq`: 1 for the channel's first, then one more for each. A seq is never given out twice, also when messages go or `keep` changes, and the seqs of a channel's messages have no gaps.
- A post takes its seq and commits with the channel locked, so no message with a lower seq can appear later: a client that has read up to a seq has seen every message before it.
- `messages` are those after `after`, oldest first, at most 50. Without `after`, the newest 50.
- `next` is what to send as `after` to go on: the seq of the last message the page covers. When there is nothing new, it is the `after` that was sent; an `after` above the newest message gets `lastSeq` back.
- `lastSeq` is the newest message's seq, 0 before the first post. While `next` is below it, there is more to read.
- When the first message is more than one above `after`, the messages between aren't shown: they are older than the newest `keep`. If a pack update raises `keep` before the next post trims, some of them can be shown again. Since seqs have no gaps, `after = first seq − 51` reads the 50 before a page.

Texts are stored as players sent them, apart from the trim. They may hold characters that change the direction of the text around them, such as U+202E, or marks without a letter to sit on. A client shows each message, and each author's name, isolated from what follows (`<bdi>`, or the isolates U+2068 and U+2069), so one message can't turn others around.

The live delivery over WebSocket (#186) sends the same messages with the same `seq`, so a client can mix both and go on from the highest seq it has.

## Keeping

A channel keeps its newest `keep` messages: each post deletes those older, in its own transaction. When a pack update lowers `keep`, reads show only the newest `keep` at once, and the channel's next post deletes the rest, at most 5000 messages. When a pack drops a kind, or chat.json, its routes answer `NOT_ENABLED` and its messages stay, for when the kind comes back.

## Locks

A post takes, in this order: the alliance for share (alliance chat), the poster's base for share, then the channel, and saves its message last. A kick, leave or disband takes the alliance for update, so it waits for posts in progress, and a post that waits for it finds the base outside, or no alliance. A save of the poster's base makes its post wait, and the other way round. Posts of one channel take turns, each holding the channel from taking its seq to its commit, a few milliseconds. A post waits at most a second for the channel, also behind other waiting posts: when one post holds it longer, as one that hangs before its commit, the others answer `503 SERVER_BUSY` after that second, and can be sent again with the same key, instead of holding their connections and their bases' share locks for long. They do hold them for up to that second: with a small pool, and many players who send again at once, other requests on that server can slow down until the channel is free. The disband deletes the channel while it holds the alliance. See [the lock order](../conventions.md).
