# Chat

Optional `chat.json` opens chat channels. Without it there is no chat, and each kind of channel the file doesn't list stays closed.

```json
{
    "world": { "maxLength": 300, "postIntervalSeconds": 10 },
    "alliance": { "keep": 1000, "requires": { "levels": [{ "buildingId": "hall", "level": 3 }] } },
    "direct": {}
}
```

| Kind       | The channel                                           |
| ---------- | ----------------------------------------------------- |
| `world`    | One per world, for every base whose home world it is. |
| `alliance` | One per alliance, for its members of the moment.      |
| `direct`   | One per pair of bases, for the two of them.           |

Each kind takes the same settings, all optional:

| Setting               | Meaning                                                                                                                             | Default                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `maxLength`           | The longest message, in code points (an emoji made of several, such as a flag, counts each of them). At most 2000.                  | 500                                              |
| `postIntervalSeconds` | How long a base waits after its post before it posts again in the same channel. 0 lets it post at once.                             | 5                                                |
| `keep`                | How many of a channel's newest messages it keeps. At most 5000.                                                                     | 200 for `world` and `direct`, 500 for `alliance` |
| `requires`            | What a base needs to post, as for a [store offer](store.md): building or research `levels` and a `vipLevel`. Reading needs nothing. | nothing                                          |

Any other key, here or at the top, stops the boot. A later kind (`match`) and settings (`filter`, an alliance's `systemMessages`) will join the file.

`chat.json` counts towards the pack's [version](versioning.md): change it, and the pack needs a new `version`. A default counts only through what the file says: the [hash](versioning.md#hashes) is of the JSON, not of the settings it gives. So a pack that leaves out `postIntervalSeconds` let bases post at once until the default became 5 seconds (#327), and makes them wait 5 seconds since, with the same hash: a database that ran it boots it as before.

## Channels

A base always chats in the channel of its home world, also while its map is another world's, and in the one of its alliance while it is a member. Who may read and post is worked out from the state of the moment, nothing is subscribed: a base that leaves or is kicked can't read or post there from that moment, and one that joins reads the whole history the channel keeps. The routes take the base's id and the kind, or the other base of a [direct thread](#direct-threads); a base can't name another world's or alliance's channel, nor a thread it isn't in.

A channel starts with its first post. A world's channel stays; an alliance's goes, with all of its messages, when the alliance is disbanded or its last member leaves. A new alliance, also one with the same name, starts a channel of its own. A direct thread stays until the accounts of both its bases are [deleted](#direct-threads).

### Direct threads

Two bases share one thread, whichever of them writes: `/bases/:id/chat/direct/:otherBaseId/messages`, with `GET` and `POST` as for the other kinds. Its first post makes it, also when both write first at the same moment; reading an empty one makes nothing.

- **Who reads:** the two bases, and nobody else. Each finds it in its [list of threads](#the-list-of-direct-threads). The thread stays readable for each of them within `keep` while their own account exists, whatever happens to their alliances or worlds later. Any other account that asks for a base's threads gets `NOT_FOUND`, as for the other kinds.
- **Who posts:** either of them, while both have the same home world (`WRONG_WORLD` otherwise). `requires` and `postIntervalSeconds` count for the base that posts, the interval in each thread on its own.
- An `otherBaseId` that is the base itself is `INVALID_RECIPIENT`, and one that no base has is `UNKNOWN_BASE`, for reading too.
- **A deleted account:** when the account of one of the two is [deleted](accounts.md#when-it-is-carried-out), the other still reads the thread and finds it in its list, with the deleted one's messages and profile under its fallback name. A post to it gets `CANNOT_MESSAGE`, which doesn't say why. While the deletion waits for its date, the base takes posts as before. From that date on it takes none, though the next maintenance pass may come later: so direct messages can't hold up the deletion. A player who [takes the deletion back](accounts.md#taking-it-back) meanwhile gets posts again. The thread and its texts [stay](accounts.md#direct-messages-stay) as long as the other's account exists. When that one is deleted too, nobody can read the thread any more, and that deletion takes it along, with all of its messages. A thread between two bases of one account would go with the account.

## Posting

`POST /bases/:id/chat/:kind/messages`, or `…/chat/direct/:otherBaseId/messages`, with `{ text }`. The text is trimmed, and refused with `INVALID_CHAT_TEXT` when nothing is left that shows: only white space, characters that are never drawn (a zero-width space, a Hangul filler) or control and format characters. A NUL, or half of a surrogate pair, is refused anywhere in it, since the database can't store either. More than `maxLength` code points is `CHAT_TEXT_TOO_LONG`. A base without what `requires` asks, counted as of now (an upgrade that has finished counts, also before the base is saved again), gets `CHAT_REQUIREMENTS_NOT_MET`.

A base that posted in the channel less than `postIntervalSeconds` ago gets `CHAT_RATE_LIMITED`, with the time it may post again. Each base's last post in each channel is kept apart from the messages, so the wait holds when the message itself is no longer kept, and two posts of one base at once, also on two servers, wait for each other: one gets through. The wait is timed with the clock of each server: from the time the server that took the last post had, to the time of the one that takes the next. A base waits only while the two times are less than the interval apart. So a server whose clock is off by a little shortens or lengthens the wait by that much. A last post timed further ahead than the interval doesn't hold the base back at first, but does once the clocks come within the interval of that time, before it and after it: a base whose last post went through a server a day ahead can wait up to twice the interval once, about a day later. With `postIntervalSeconds: 0` a base never waits.

A message's `postedAt` is the time of the server that took it. Servers' clocks may differ a little, so times can go back a little from one message to the next: `seq` is the order.

The message keeps its author as they were: `author` holds the name, avatar, frame and alliance tag of the moment it was posted, and `authorBaseId` leads to the base as it is now. In a pack that makes VIP levels [public](vip.md#public-level), `author` also has `vipLevel`, the level at that moment. A message posted while levels weren't public has none, and while a pack keeps them private, reading a channel shows none. Like any change a player asks for, a post needs an `Idempotency-Key`: sent again, it gets the first answer, also after the message is gone, and posts nothing.

## Reading

`GET /bases/:id/chat/:kind/messages?after=<seq>`, or `…/chat/direct/:otherBaseId/messages?after=<seq>`, answers `{ channel, messages, next, lastSeq }`:

- `channel` says which channel the page is of: `{ kind: "world", worldId }`, `{ kind: "alliance", allianceId }` or `{ kind: "direct", baseIds }`, with the ids of the two bases, the lower one first, so both of them see the same channel. Every message, and the answer to a post, names its channel too. A seq counts within one channel only: when the channel is another than the one a client read before, such as after its base changed alliance, the client drops what it had and starts again without `after`.
- Every message has a `seq`: 1 for the channel's first, then one more for each. A seq is never given out twice, also when messages go or `keep` changes, and the seqs of a channel's messages have no gaps.
- A post takes its seq and commits with the channel locked, so no message with a lower seq can appear later: a client that has read up to a seq has seen every message before it.
- `messages` are those after `after`, oldest first, at most 50. Without `after`, the newest 50.
- `next` is what to send as `after` to go on: the seq of the last message the page covers. When there is nothing new, it is the `after` that was sent; an `after` above the newest message gets `lastSeq` back.
- `lastSeq` is the newest message's seq, 0 before the first post. While `next` is below it, there is more to read.
- When the first message is more than one above `after`, the messages between aren't shown: they are older than the newest `keep`. If a pack update raises `keep` before the next post trims, some of them can be shown again. Since seqs have no gaps, `after = first seq − 51` reads the 50 before a page.

Texts are stored as players sent them, apart from the trim. They may hold characters that change the direction of the text around them, such as U+202E, or marks without a letter to sit on. A client shows each message, and each author's name, isolated from what follows (`<bdi>`, or the isolates U+2068 and U+2069), so one message can't turn others around.

The live delivery over WebSocket (#186) sends the same messages with the same `seq`, so a client can mix both and go on from the highest seq it has.

## Unread

The server keeps how far each base has read each of its channels: one seq, its mark. The two bases of a direct thread have one each.

`POST /bases/:id/chat/:kind/read`, `kind` being `world` or `alliance`, or `…/chat/direct/:otherBaseId/read`, with `{ seq }`, marks every message up to `seq` as read and answers `{ channel, lastSeq, unread }`. A client sends the highest seq it has shown.

- **`unread`** is how many messages the base would still be shown above its mark: among the newest `keep`, without its own and without removed ones, and at most 100. So 100 means 100 or more. A message of the base's own never marks the others before it as read.
- **A mark only moves forward**, and at most to the newest message. A lower `seq` changes nothing and a higher one marks what is there, so the next message is unread. Of two marks at once, also on two servers, the higher one stays.
- **No `Idempotency-Key`:** sent twice, or late, a mark changes nothing more, so the route takes none, and saves none for each of the many marks a client sends. The answer to a repeat is how things stand then.
- **A new member starts at the moment it joins**, also when it was in the alliance before: what is there by then is read, and it can still read it. A new base starts in its world's channel at its founding. The join and the founding set the mark to the channel's newest seq in their own transaction, so no clock counts.
- **Without a mark everything counts.** That is so in every direct thread until the base's first mark there, for a base that was there before the channel's first message, and for one from before the server kept marks. A mark in a direct thread that has no message yet makes nothing.
- Reading messages doesn't mark them, since a client may load what it doesn't show.

### The summary

`GET /bases/:id/chat` answers where the base stands in all of them at once, for a badge:

```json
{
    "world": { "channel": { "kind": "world", "worldId": "…" }, "lastSeq": 1204, "unread": 100 },
    "alliance": {
        "channel": { "kind": "alliance", "allianceId": "…" },
        "lastSeq": 87,
        "unread": 3
    },
    "direct": { "unreadThreads": 2, "unread": 14 },
    "mutedUntil": null
}
```

A kind is null when the pack doesn't open it, and `alliance` also while the base is in none; without `chat.json` all are. `direct` says in how many direct threads the base has unread messages, and how many those are together, both at most 100; the [list](#the-list-of-direct-threads) says which. `mutedUntil` is always null until operators can mute a base (#158). When a `channel` is another than before, such as after a change of alliance, the client drops what it had of the old one.

A client may ask for it often: it locks and writes nothing. It reads at most the 100 newest unread messages of a channel, and none when all are read. Only messages that don't count, such as the base's own, make it read on, up to `keep`. So a client that has shown everything before its own post marks that post as read too. For the direct threads it reads at most 100 with unread messages and 100 of those messages, also for a base with thousands of threads, all read or all unread.

### Marks

The routes that mark answer `NOT_ENABLED`, `NOT_IN_ALLIANCE`, `UNKNOWN_BASE` and `INVALID_RECIPIENT` as reading does. A base that is kicked before the answer marks nothing. A mark goes with its channel, and with the [deletion](accounts.md#when-it-is-carried-out) of its base's account; one of an alliance that the base left stays until then, and moves up when the base comes back. In a thread with a deleted account, the other base still marks.

## The list of direct threads

`GET /bases/:id/chat/direct?after=<cursor>` answers `{ threads, next }`: the base's direct threads, the one with the newest message first, at most 50 on a page. Each is `{ otherBaseId, profile, lastSeq, lastMessage, unread }`. `profile` is the other base as it is now, unlike the `author` of a message, `lastMessage` is `{ text, authorBaseId, postedAt }`, and `unread` is the count that a [mark](#unread) in the thread answers. `next` is what to send as `after` for the following page, or null on the last one. Listing makes nothing, and a base that never wrote or got a direct message has no threads.

Threads are ordered by the time of their newest message, and at the same time by the other base's id, so no two share a place. The cursor names a place in that order, `<time>/<other base id>`, not a page number or a thread: it works on when the thread it came from has moved.

A new message moves its thread to the top, also while a player pages. Following `next` to the end:

- gives every thread that got no message meanwhile exactly once;
- may leave out a thread that got one, when it moved from a page not read yet to above the place read. It is not lost: it is on the pages before now.

So a client that has reached the end, or comes back to the list later, reads again from the start, page by page, until a page has nothing new, and keeps for each `otherBaseId` the entry with the highest `lastSeq`. `postedAt` is the time of the server that took the message. So a server whose clock is behind can move a thread down, and then it can come twice; or it puts a new message below threads that were active in that difference, where a read of the whole list still finds it.

A thread never leaves the list of a base whose account exists, also when the other account is deleted. The list needs the kind `direct` (`NOT_ENABLED` otherwise).

## Keeping

A channel keeps its newest `keep` messages: each post deletes those older, in its own transaction. It leaves one that another transaction holds to the next post, so nobody waits to post while the [deletion](accounts.md#when-it-is-carried-out) of an account gives its messages the fallback name. When a pack update lowers `keep`, reads show only the newest `keep` at once, and the channel's next post deletes the rest, at most 5000 messages. In a direct thread with a deleted account no post comes any more, so there they stay, hidden, until the thread [goes](#direct-threads). When a pack drops a kind, or chat.json, its routes answer `NOT_ENABLED` and its messages stay, for when the kind comes back.

## Locks

A post locks its poster's base, then the channel, and saves its message last. The posts of one base, its saves, and a kick or leave of it take turns on the base: each waits for the posts that came before it, and later posts wait for it. A post waits at most a second for its base, and then answers `503 SERVER_BUSY`. So however many messages a player sends, they can't keep their base from being saved or themselves from being kicked: each waits a few milliseconds for every post in progress before it, and at most about two seconds for each base it locks when another base's post hangs in the channel (below). A post takes no lock on the alliance: a kick, a leave, a disband and the deletion of a member's account lock the base of every member they take out, and of a few others, such as the one who kicks, and wait only for the posts of those. A post of a member they take out that waits for them finds its base outside, and gets `NOT_IN_ALLIANCE`. A direct message takes no lock on the other base either, so the other player's saves never wait for direct messages. Between the poster's base and the channel it takes the other base's account for key share, which only the account's [deletion](accounts.md#when-it-is-carried-out) waits for, no save, sign-in or ban: a message comes before the deletion or gets `CANNOT_MESSAGE`. Posts of one channel take turns, each holding the channel from taking its seq to its commit, a few milliseconds. A post waits at most a second for the channel too, also behind other waiting posts: when one post holds it longer, as one that hangs before its commit, the others answer `503 SERVER_BUSY` after that second, instead of holding their connections and their bases' locks for long. Of the posts that one base sent at once, one waits for the channel and the others for the base, all during the same second. One of them can still get the base when the first gives up, and then waits for the channel for a second of its own, so work behind them waits at most about two seconds for that base. A kick also locks the base of the one who kicks, and a disband those of all members, one after the other: while a channel hangs and many members post without a pause, a disband can get `503 SERVER_BUSY` itself. Posts do hold their connections for that long, and so do copies of one post, sent at once with the same key: they wait for each other at the key, not at the base, and also [about a second](../getting-started.md#sending-a-request-twice). With a small pool, and many players who send again at once, other requests on that server can slow down until the channel is free. The disband deletes the channel while it holds the bases of all members, so no post can bring it back. The deletion of an account locks all direct threads of its bases last, by key, after waiting for the posts in progress to and from them. Then it deletes those whose other account is deleted already. So when both accounts of a thread are deleted at the same moment, on two servers, one deletion waits for the other's commit, and deletes the thread. When it waits longer than the [limit on one lock](../getting-started.md#setup), it fails, and the next pass carries it out. A post can't bring it back: one to a deleted account is refused, and one from it too.

The second for the base counts whatever holds it, also when no channel hangs. A save takes milliseconds, but one that waits for something itself, such as an attack or a disband that waits for another base, holds the base meanwhile. A post that comes during that gets `503 SERVER_BUSY` after a second, though the save goes through. The player's message isn't posted then, and nothing of it is saved: the client shows it as not sent yet, waits for the `Retry-After` of the answer, and sends it again with the same key, which posts it once.

A mark of what a base has [read](#unread) holds up no post, save or kick, and waits for none: it locks neither the base nor the alliance, only the base's own mark, and its account for key share, which only the account's deletion waits for. From the date of that deletion on, a base marks nothing any more, so marks can't hold the deletion up either. Only a base's first mark in a channel also locks the channel, for key share, which no post waits for. A mark in a direct thread ends by noting on the messages it covers that their recipient has read them, which takes them out of an index of unread messages. It passes over a message that something else holds, so it waits for none; the counts go by the mark, so they are right all the same. A post leaves a message that a mark holds to the next post, as it does for a deletion. The deletion of the other account waits for such a mark, since it gives the messages the fallback name. A disband waits for every mark in progress there, first or not, since it deletes the channel with its marks. The deletion of an account waits for a first mark in the direct threads of its bases, which it locks.

See [the lock order](../conventions.md).
