# Live updates

A WebSocket that tells an online player when something changes for them, so that a client doesn't poll. Most news only rings, and the client reads it through the HTTP routes; the [alliance feed](#the-alliance-feed) brings the item itself. Everything can be read through those routes too, so polling always keeps working without it. The decisions behind it are in [#186](https://github.com/Kertsu/4x-engine/issues/186).

This is the core: connecting, the relay between servers, and the hello, and the [alliance feed](#the-alliance-feed). What rings on the base and inbox topics, and chat, come with later slices.

## Connecting

A socket is for one of the account's bases: `GET /live?baseId=<id>`. To watch another base, open another socket.

- **Mobile and other clients that can set headers** send `Authorization: Bearer <access token>`, as on every route.
- **Browsers**, which can't set a header on a WebSocket, first get a ticket with `POST /live/ticket` and the bearer header. The answer is `{ ticket, expiresAt }` (201). Then they connect to `GET /live?baseId=<id>&ticket=<ticket>`. A ticket opens one socket, on any server of the same database, within 30 seconds, and never after the access token it was issued with expires. Ask for a new one for every connect. It takes no `Idempotency-Key`: an unused ticket just expires.

The server doesn't check the `Origin` of a socket: it opens only with an access token or a ticket, never with a cookie, so a page of another site can't open one in a player's name. Every ticket of a connect to `/live` is spent before anything else the route does, whatever comes of it: also when it is refused, when a header is used instead, when it is sent twice, and under any spelling of its key that Fastify reads as `ticket` (any case, `%xx` escapes). Only one ticket opens a socket: a request without a header that sends two gets 400 `TOO_MANY_TICKETS`. A ticket holds the account's id, signed with `AUTH_SECRET`, which says whose [budget](content-pack/rate-limits.md#live-updates) a connect uses and nothing more; what it opens is up to the database. So servers take each other's tickets also when their secrets differ, and beside a server of a version that didn't sign them. The client needn't read it. The server keeps only a hash of each ticket, and every log line shows `=[hidden]` in place of the value of every such key (see [logging](conventions.md)), so a ticket that was logged is spent already. The refusals that come before that (503 of a server that is starting, outdated or stopping, or whose clock is wrong, 426 and 429 in the table below) read nothing from the database, so they don't spend it: it still works until its 30 seconds are over.

The server checks everything before it upgrades the connection, so a refused connect is an ordinary HTTP answer, as on the other routes, after which the server closes the connection:

| Status | `error`                                           | When                                                                                                                                                                                                             |
| ------ | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `BAD_REQUEST`                                     | `baseId` is missing or not a UUID.                                                                                                                                                                               |
| 401    | `UNAUTHORIZED`                                    | No valid access token, or a ticket that is unknown, spent or expired.                                                                                                                                            |
| 401    | `ACCESS_TOKEN_EXPIRED`, `SESSION_REVOKED`         | As on the other routes. A ticket's session is read again on connect, so one that ended since is refused.                                                                                                         |
| 404    | `NOT_FOUND`                                       | The base doesn't exist or belongs to another account. Both get the same answer.                                                                                                                                  |
| 426    | `CLIENT_UPDATE_REQUIRED`                          | The app is older than the pack's [floor](content-pack/versioning.md#the-oldest-app-version), as on the other routes. A browser sends no version on a WebSocket, so it is refused on `POST /live/ticket` instead. |
| 426    | `WEBSOCKET_REQUIRED`                              | The request wasn't upgraded to a WebSocket (below). It says nothing about the base, and the ticket still works.                                                                                                  |
| 429    | `RATE_LIMITED`                                    | Over the [budget](content-pack/rate-limits.md) of reads. Connect again after `Retry-After`.                                                                                                                      |
| 503    | `SERVER_STARTING`, `PACK_OUTDATED`, `CLOCK_WRONG` | The server [takes no players](content-pack/versioning.md#deploying-a-new-pack) yet, or no more. Connect again after `Retry-After`.                                                                               |
| 503    | `SERVER_BUSY`                                     | The database is busy, as on the other routes. Connect again after `Retry-After`. A server that is stopping answers with a plain 503.                                                                             |

Connect on a new connection, or on one whose earlier requests all have their answer, and send nothing more before the server answers. A connect behind a request that still waits opens no socket: it gets 426 `WEBSOCKET_REQUIRED`, and so does a request to `/live` that asks for no WebSocket, for something else besides one (`Upgrade: websocket, h2c`), or with a broken handshake. A client that did ask for one connects again on a new connection, with the same ticket within its 30 seconds. Both answers with 426 are told apart by `error`: only `CLIENT_UPDATE_REQUIRED` means that the player must update.

The path decides which route a connect asks for, however the URL is written: an absolute one (`GET https://host/live?baseId=… HTTP/1.1`) or one with escapes (`/l%69ve`) works too.

## Messages

The first message on every socket is the hello, where each topic stands:

```json
{
    "type": "hello",
    "base": { "id": "…", "version": 12 },
    "inbox": { "unread": 2, "latestId": "…" },
    "alliance": {
        "id": "…",
        "feedCursor": { "members": 7, "announcements": "…/…", "rallies": 3 }
    }
}
```

`inbox.unread` counts the unread reports the inbox shows, and `latestId` is its newest report, or null. `alliance` is the base's alliance and where [its feed](#the-alliance-feed) stands, or null when it is in none. Later slices add fields.

**After every hello, the client reads its base again**, whatever `version` says: the version rises only when the base itself is saved, so a march sent at it while the player was away changes nothing there. For the other topics it fetches only what changed since what it has. The server keeps no messages for a client that was away.

Every other message is an envelope:

```json
{ "topic": "base:…", "type": "…", "cursor": 13, "data": {} }
```

Without `data` it is a doorbell: the client fetches the news through the HTTP route of that topic. `cursor` says how far the topic has come; a client that sees a gap fetches with `?after=`. The server decides the topics, from the base the socket is for: `base:<baseId>` and `inbox:<baseId>`, and `alliance:<allianceId>` while the base is in an alliance. A client never names one.

`{ "type": "resync" }` means that messages may have been lost on the server's side. The client waits a random moment of up to 5 seconds, then reads again as after a hello, so that the clients of all servers don't read at once. A socket gets at most one `resync` every 3 seconds; one that comes sooner is held until then, and those held meanwhile become one, as do those from before its hello, which come right after it.

The client sends nothing. It answers the server's pings, which browsers and WebSocket libraries do by themselves.

## The alliance feed

While its base is in an alliance, a socket gets the alliance's feed on `alliance:<allianceId>`. Each message is a courier: its `data` is the item exactly as the HTTP route shows it, built by the same code.

| `type`                | `data`                                                                                         | `cursor`                                     | Route to read it again                  |
| --------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------- |
| `member.joined`       | The member, as in `members` of `GET /bases/:id/alliance`                                       | `members`: the alliance's membership version | `GET /bases/:id/alliance`               |
| `member.left`         | `{ baseId, leaderBaseId }`: who left, was kicked or had its account deleted, and who leads now | `members`                                    | `GET /bases/:id/alliance`               |
| `announcement.posted` | The announcement, as in `GET /bases/:id/alliance/announcements`                                | `announcements`: `<postedAt>/<id>`           | `GET /bases/:id/alliance/announcements` |
| `rally.created`       | The rally, as in `GET /bases/:id/rallies`                                                      | `rallies`: how many it has started           | `GET /bases/:id/rallies`                |

There is a cursor for each kind of item, and the hello's `alliance.feedCursor` holds where each stands. The membership version rises by one with each join, leave or kick, and is 1 once an alliance is founded, so a `member.*` cursor that skips a number means a gap: the client reads the roster again. The `rallies` cursor works the same way: it counts the rallies the alliance has started, 0 before the first, so of two rallies the one that commits later has the higher cursor, whichever servers took them and whatever their clocks say. The client compares it as a number. A `rally.created` one above what it has is the next rally; one that skips a number, or a hello with another number than it has, means it reads the rallies route, which lists every current rally at once; and one at or below what it has was counted already. The announcements' cursor is the newest post's place, in the format of the announcements route's `next` and `?after=`. That route pages back to older posts, so after a hello or a `resync` the client reads the first page and stops at the cursor it had. A message that went out as a [doorbell](#between-servers) because it was too large keeps its `cursor`, so the client reads it the same way; none of the feed's items comes near that size.

**Joining and leaving.** A socket follows its base into an alliance and out of it without reconnecting, on every server: when the base founds one, is approved into one, joins an open one, accepts an invite, leaves, is kicked, or its alliance disbands. Each time it gets `{ "type": "alliance", "alliance": { "id", "feedCursor" } }`, or `"alliance": null`. No socket closes for it, unless its server can't read the base's alliance (below). The client reads the new alliance's roster, announcements and rallies through the routes, or forgets the old one's.

The server first listens to the new alliance, then reads where the base is and how far the feed has come, and only then tells the client, in the hello or in that message. So whatever happens in between, on any server, is in what it read or in a message it gets: a new post, but also a kick or a disband, after which the socket ends with `"alliance": null`. Messages that come meanwhile follow the news of the alliance. An item may come although the cursor counts it already; the client skips it.

**Who gets what.** A courier goes to the sockets of the members only. Every message on the topic carries the alliance's membership version at the moment it committed, which the server keeps to itself. A server passes it on only to sockets whose base is in the alliance's roster at that version or later, and reads the roster again only when a message is newer than the roster it has. So a member who was kicked gets nothing that committed after the kick, even when the kick's own message reaches its server later, or never: the server finds it missing from the roster, lets go of its socket and sends it `alliance: null`. A message that committed before the kick but arrives after it may be dropped for the kicked member, who can no longer read it over HTTP either. When a server can't check a message against a roster, because the read failed or bases kept joining while it read, it drops the message and sends the alliance's sockets `resync`, for every message it drops, within each socket's limit of one every 3 seconds. The message may have been a kick or the disband, so it then also reads again which alliance the bases of those sockets are in.

**Beside a server without live updates.** In a rolling deploy, a server of the version before may still change an alliance's members. It publishes nothing, but triggers on `alliance_memberships` raise the membership version for every server that writes there, in the same transaction. So the next message on the topic makes each server read the roster again, and a member that was kicked, or left, through the old server gets nothing that committed after. That message takes its socket off the feed and tells it `alliance: null`.

Until then nothing tells the clients of the change. The kicked member's socket stays open, without news, and its client still shows the alliance until such a message, a `resync` after a gap between servers or its next connect, at the latest once its access token expires; over HTTP it is in no alliance already. After a disband no message comes any more, so only the last two tell it. A base that joined through the old server follows its alliance from its next connect or such a gap. The other members see a `member.*` cursor that skips a number, or read the roster on their next hello.

**Beside a server with the older rally cursor.** The first servers with live updates gave a rally's cursor as the text `<startedAt>/<id>`, or null for none. Beside one of them, in a rolling deploy, a client may see both kinds, and can't compare them: whenever the cursor isn't the number it expects, it reads the rallies route. A rally that the older server starts still reaches every member at once, with a text as its cursor. The client takes the item and keeps the number it has. A trigger on `rallies` counts that rally too, so the next hello of a new server, or the next rally one starts, skips a number, and the client reads the route. A socket on the older server still gets a text in its hello, which can go back as before, until that server is gone.

**For publishers.** Every message on `alliance:<allianceId>` carries its audience, the alliance's membership version, read in the transaction that publishes it under the alliance's lock: publish it with `publishToAlliance` in `live-alliance-feed.ts`, whose type asks for one. Live chat in an alliance (#190) does the same. A server that gets a message without one can't tell who may read it: it logs it, drops it and sends `resync`. Once players can block each other, a courier won't go to the sockets of those who blocked its author.

**What it costs.** Each item is one message on the relay, however many members are online. Each server listens to the topic once for all its sockets of the alliance, reads the roster once per change of the members, and reads nothing per socket and message. A base's own membership changes are told to its servers on an internal topic, which no client gets, and each server with a socket of that base then reads its alliance: once to learn which it is, and once more after it listens to it.

A socket that connects reads its base's alliance and its hello as a request does, so it doesn't wait for a turn behind the background work. Like every request, it does wait for a step that [runs alone](conventions.md), such as most steps of pruning and a refund: if that takes longer than a wait for a lock may (`DATABASE_LOCK_TIMEOUT_SECONDS`), the connect gets 503 `SERVER_BUSY`, or the socket closes with 1013 when it was open already. All other reads of the feed are [background work](conventions.md): each server makes them one at a time, on the connection its loops and the [check of its sockets' sessions](#when-its-session-ends) use, so they never take one from requests, however many alliances need one at once. They take turns: a check waits behind one read of the feed at most, and a read of the feed behind one check, also while the other keeps failing. Notices that come while a read of the same roster or base waits need no other read. An alliance's messages wait for its roster in the order they came, so a slow read delays them and changes nothing else. With 200 alliances whose rosters a server must read at once, one message each, the last waited about 0.3 seconds on an idle test machine, and 0.4 seconds under load.

When a server's relay may have missed messages, its sockets get `resync`, and besides [checking their sessions](#when-its-session-ends) the server reads the alliance of every base it has sockets for, in one read, and moves the sockets whose alliance changed, since a message of a join or a disband may have been lost too. When that read fails, the server makes the same one read again, after a pause that doubles each time from about a second up to 30 seconds, until it works, all its sockets have closed or the server stops, as the check of the sessions does. It never becomes a read per base, and it closes no socket: most bases are where they were. More messages missed meanwhile wait for the next try. The rosters it has stay good: a message of newer members makes it read them again. A read of a base that a newer notice of its membership or missed messages overtook isn't used, but made again.

**When a base's alliance can't be read.** A base is read on its own only when a notice of its membership came, or when the read for all bases found it in another alliance than its sockets follow. When that read fails, its sockets follow the wrong alliance, or none. They get `resync`, and the server reads the alliance again after 1, 2 and 4 seconds. If the last read fails too, it closes them with 1013, and their clients connect again. A new notice of the base's membership starts over, and once the base's last socket closes, nothing more is read. A socket leaves the feed as soon as its server closes it, such as when its session ended, even if its client doesn't answer the close.

**While the database is away.** New connects are refused, or closed with 1013, and a message that needs a new roster is dropped with `resync`. What an open socket gets depends on how long the server can't read:

| Away for    | A socket after a gap in the relay                                                                                                                             | A socket whose base's own read fails                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| A second    | Stays open. The server checks its base within about 3 seconds.                                                                                                | Stays open, gets `resync`, then its alliance.                            |
| A minute    | Stays open. The server tries its one read 6 to 8 times, or fewer when each hangs first, and checks the base at most 30 seconds after the last one that fails. | Closes with 1013 after four failed reads and the 7 seconds between them. |
| Ten minutes | The same, with a try every 15 to 30 seconds. As always, it closes with 4001 once its access token expires.                                                    | The same.                                                                |

Until the check works, a socket whose base moved unheard follows the alliance it did: it gets nothing that committed after its base left, since each message is checked against the roster, and nothing yet of an alliance its base joined. Its client is told once the check works.

## Closing

| Code | Meaning                                                                   | The client                                         |
| ---- | ------------------------------------------------------------------------- | -------------------------------------------------- |
| 1008 | It sent a message.                                                        | Stops: it has a bug.                               |
| 1009 | It sent a message over 1 KiB.                                             | Stops: it has a bug.                               |
| 1012 | The server stops, its pack is outdated, or its clock is wrong.            | Connects again after a short random pause.         |
| 1013 | The server couldn't read the hello, or the alliance of the socket's base. | After a random pause, longer after each failure.   |
| 4000 | A newer socket of the same session took its place.                        | Doesn't connect again by itself.                   |
| 4001 | The access token it connected with has expired.                           | Refreshes the session, then connects again.        |
| 4002 | Its session ended. The reason says why.                                   | Acts as on `SESSION_REVOKED` with that reason.     |
| 1006 | No code: the server dropped it, or the network did.                       | Connects again, waiting longer after each failure. |

The server drops a socket without a code when it misses two pings in a row (one every 30 seconds), and when its client reads so slowly that more than 1 MiB waits to be sent to it.

A session may hold `LIVE_CONNECTIONS_PER_SESSION` sockets (default 2) on one server; another one closes its oldest with 4000. Servers don't count each other's.

### When its session ends

A session ends by a logout, by signing out everywhere, because a spent refresh token was sent again, by a new session past the limit, by a [ban](content-pack/accounts.md#bans) or by an [account deletion](content-pack/accounts.md#deleting-an-account). Its sockets on every server then close with 4002, and the close reason is the `reason` that `SESSION_REVOKED` gives on the other routes, such as `logout` or `signed-in-elsewhere` (see [ending sessions](content-pack/accounts.md#ending-sessions)). The client doesn't connect again with that session. After `signed-in-elsewhere` it doesn't sign in again by itself either: it waits until the player taps to. A new socket or ticket of an ended session is refused with 401 `SESSION_REVOKED`.

The account's other sessions keep their sockets, and so does a session that starts later: the servers close only the sessions the revocation lists. How it works:

- A listener of `account.sessions-revoked` asks for after-commit work, which tells every server through the relay which sessions ended, and why: ids and the reason, never a token. At most 100 sessions go in one message. A revocation that rolls back tells nobody.
- A socket reads its session again once it has started to listen for that, before its hello. A session that ended while the socket was being checked and opened, on this server or another, closes it then.
- Such a message may be lost, as every live message may (see below). Each time a server's relay may have missed messages and all its sockets get `resync`, the server also reads, in one query, the sessions of all its sockets, and closes those that have ended. A session whose row is gone ended with its account's deletion, and closes with `deletion`. That read is background work of the server, like its loops and the [reads of the alliance feed](#the-alliance-feed). A read that fails, such as on a busy database, is tried again after a pause that doubles each time from about a second up to 30 seconds, until one works or the server stops; more messages missed meanwhile wait for it, and it checks the sockets open when it runs.
- If even that misses it, such as when the server that ended the session stopped before it could send the message, the socket closes at its access token's expiry with 4001 (`ACCESS_TOKEN_TTL_SECONDS`, 15 minutes by default), and its refresh is refused.

## Between servers

Every server passes on to its sockets what any server publishes, through a relay. A single server uses the same path. The relay is Postgres `LISTEN`/`NOTIFY` on the channel `live_updates`:

- Each server holds **one more connection** for it, outside the pool and besides the one of the [pack check](getting-started.md#outdated-server), for as long as it runs. It listens on it and sends on it, so live messages take no connection from requests. `pg_stat_activity` shows it as `4x-engine live relay`.
- `LISTEN` needs a session of its own. It doesn't work through a pooler in transaction mode, such as PgBouncer with `pool_mode = transaction`: point `DATABASE_URL` at Postgres or at a pooler in session mode, or turn live updates off.
- When that connection is lost, the server connects again, waiting from half a second up to 30 seconds between tries, and sends `resync` to every socket once it listens again: what was sent meanwhile is gone. Its sockets stay open meanwhile, and it closes those whose session ended meanwhile (see [above](#when-its-session-ends)).
- It checks every 30 seconds that the connection still answers; one that doesn't counts as lost.
- A message to publish is dropped while the connection is lost, when more than 1,000 wait to be sent, or when sending it fails or its connection is given up while it waits, and when even its doorbell is too large. Each drop is counted, and once the server can send again it sends one notice on the channel: every server, the sender too, sends `resync` to all its sockets, because nobody knows whose message was lost. Each server passes `resync` on at most once every 3 seconds, the last one after the interval, because each one makes every client read again, from a database that may be what is slow. A full queue is logged once each time it fills.
- `NOTIFY` takes less than 8,000 bytes. A message whose JSON is over 7,000 bytes, counted in bytes and not characters, goes out without its `data`, as a doorbell.

A message is published once the action that caused it has committed, never when it rolls back: a listener of a domain event asks for it with `LivePublisher.publishAfterCommit` (see [after commit](conventions.md)). It may be lost, and never fails or slows the action.

## Settings

| Variable                       | Default | Meaning                                                                             |
| ------------------------------ | ------- | ----------------------------------------------------------------------------------- |
| `LIVE_ENABLED`                 | `true`  | `false` removes `GET /live` and `POST /live/ticket`, and opens no relay connection. |
| `LIVE_CONNECTIONS_PER_SESSION` | 2       | Sockets one session may hold on one server, from 1 to 100.                          |

When the server stops, it closes every socket with 1012 before it finishes the requests in progress, and ends those that haven't closed a second later, so a socket never holds up the shutdown. A socket that opens while it stops, because its connect was already under way, is closed and ended the same way. A [check of their sessions](#when-its-session-ends) or a read of the [alliance feed](#the-alliance-feed) in progress isn't tried again, and those that wait for a pause or for their turn, also behind a step of the server's loops, are dropped. The server waits for the ones in progress only after the requests in progress, when it accepts no more connections, and before it closes its database connections.

A server whose pack is [outdated](content-pack/versioning.md#deploying-a-new-pack) closes its sockets the same way as soon as it notices, and stops checking their sessions and reading their alliances: it reads nothing more from the database, so it couldn't tell which have ended or moved. A check that still waits for its turn then ends without a line in the log, as at a stop. It gives no tickets and takes no sockets either (`503 PACK_OUTDATED`), so the clients end up on a server with the new pack. One that reaches an outdated server first tries again.

A server whose [clock is wrong](getting-started.md#wrong-clock) does the same, with `503 CLOCK_WRONG`, until its clock is right. Then it takes sockets again; the ones it closed are gone, and their clients have connected to another server or try again.

Maintenance deletes [tickets that expired unused](content-pack/pruning.md#live-tickets).
