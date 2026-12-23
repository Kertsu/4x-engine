# Live updates

A WebSocket that tells an online player when something changes for them, so that a client doesn't poll. It only rings: the client still reads everything through the HTTP routes, and polling always keeps working without it. The decisions behind it are in [#186](https://github.com/Kertsu/4x-engine/issues/186).

This is the core: connecting, the relay between servers, and the hello. What rings on each topic comes with later slices (base and inbox doorbells, the alliance feed, chat).

## Connecting

A socket is for one of the account's bases: `GET /live?baseId=<id>`. To watch another base, open another socket.

- **Mobile and other clients that can set headers** send `Authorization: Bearer <access token>`, as on every route.
- **Browsers**, which can't set a header on a WebSocket, first get a ticket with `POST /live/ticket` and the bearer header. The answer is `{ ticket, expiresAt }` (201). Then they connect to `GET /live?baseId=<id>&ticket=<ticket>`. A ticket opens one socket, on any server of the same database, within 30 seconds, and never after the access token it was issued with expires. Ask for a new one for every connect. It takes no `Idempotency-Key`: an unused ticket just expires.

The server doesn't check the `Origin` of a socket: it opens only with an access token or a ticket, never with a cookie, so a page of another site can't open one in a player's name. Every ticket sent to `/live` is spent before anything else the route does, whatever comes of the request: also when it is refused, when a header is used instead, when it is sent twice, and under any spelling of its key that Fastify reads as `ticket` (any case, `%xx` escapes). Only one ticket opens a socket: a request without a header that sends two gets 400 `TOO_MANY_TICKETS`. The server keeps only a hash of each ticket, and every log line shows `=[hidden]` in place of the value of every such key (see [logging](conventions.md)), so a ticket that was logged is spent already. The refusals that come before the route (503 of a server that is starting, outdated or stopping, 426 and 429 in the table below) read nothing from the database, so they don't spend it: it still works until its 30 seconds are over.

The server checks everything before it upgrades the connection, so a refused connect is an ordinary HTTP answer, as on the other routes, after which the server closes the connection:

| Status | `error`                                   | When                                                                                                                                                                                                             |
| ------ | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `BAD_REQUEST`                             | `baseId` is missing or not a UUID.                                                                                                                                                                               |
| 401    | `UNAUTHORIZED`                            | No valid access token, or a ticket that is unknown, spent or expired.                                                                                                                                            |
| 401    | `ACCESS_TOKEN_EXPIRED`, `SESSION_REVOKED` | As on the other routes. A ticket's session is read again on connect, so one that ended since is refused.                                                                                                         |
| 404    | `NOT_FOUND`                               | The base doesn't exist or belongs to another account. Both get the same answer.                                                                                                                                  |
| 426    | `CLIENT_UPDATE_REQUIRED`                  | The app is older than the pack's [floor](content-pack/versioning.md#the-oldest-app-version), as on the other routes. A browser sends no version on a WebSocket, so it is refused on `POST /live/ticket` instead. |
| 429    | `RATE_LIMITED`                            | Over the [budget](content-pack/rate-limits.md) of reads. Connect again after `Retry-After`.                                                                                                                      |
| 503    | `SERVER_STARTING`, `PACK_OUTDATED`        | The server [takes no players](content-pack/versioning.md#deploying-a-new-pack) yet, or no more. Connect again after `Retry-After`.                                                                               |
| 503    | `SERVER_BUSY`                             | The database is busy, as on the other routes. Connect again after `Retry-After`. A server that is stopping answers with a plain 503.                                                                             |

Connect on a new connection, or on one whose earlier requests all have their answer, and send nothing more before the server answers. A connect behind a request that still waits opens no socket: it gets an ordinary answer.

## Messages

The first message on every socket is the hello, where each topic stands:

```json
{ "type": "hello", "base": { "id": "…", "version": 12 }, "inbox": { "unread": 2, "latestId": "…" } }
```

`inbox.unread` counts the unread reports the inbox shows, and `latestId` is its newest report, or null. Later slices add fields.

**After every hello, the client reads its base again**, whatever `version` says: the version rises only when the base itself is saved, so a march sent at it while the player was away changes nothing there. For the other topics it fetches only what changed since what it has. The server keeps no messages for a client that was away.

Every other message is an envelope:

```json
{ "topic": "base:…", "type": "…", "cursor": 13, "data": {} }
```

Without `data` it is a doorbell: the client fetches the news through the HTTP route of that topic. `cursor` says how far the topic has come; a client that sees a gap fetches with `?after=`. The server decides the topics, from the base the socket is for: `base:<baseId>` and `inbox:<baseId>`. A client never names one.

`{ "type": "resync" }` means that messages may have been lost on the server's side. The client waits a random moment of up to 5 seconds, then reads again as after a hello, so that the clients of all servers don't read at once. A socket gets at most one `resync` every 3 seconds; one that comes sooner is held until then, and those held meanwhile become one.

The client sends nothing. It answers the server's pings, which browsers and WebSocket libraries do by themselves.

## Closing

| Code | Meaning                                             | The client                                         |
| ---- | --------------------------------------------------- | -------------------------------------------------- |
| 1008 | It sent a message.                                  | Stops: it has a bug.                               |
| 1009 | It sent a message over 1 KiB.                       | Stops: it has a bug.                               |
| 1012 | The server stops, or its pack is outdated.          | Connects again after a short random pause.         |
| 1013 | The server couldn't read the hello.                 | Connects again after a pause.                      |
| 4000 | A newer socket of the same session took its place.  | Doesn't connect again by itself.                   |
| 4001 | The access token it connected with has expired.     | Refreshes the session, then connects again.        |
| 4002 | Its session ended. The reason says why.             | Acts as on `SESSION_REVOKED` with that reason.     |
| 1006 | No code: the server dropped it, or the network did. | Connects again, waiting longer after each failure. |

The server drops a socket without a code when it misses two pings in a row (one every 30 seconds), and when its client reads so slowly that more than 1 MiB waits to be sent to it.

A session may hold `LIVE_CONNECTIONS_PER_SESSION` sockets (default 2) on one server; another one closes its oldest with 4000. Servers don't count each other's.

### When its session ends

A session ends by a logout, by signing out everywhere, because a spent refresh token was sent again, by a new session past the limit, by a [ban](content-pack/accounts.md#bans) or by an [account deletion](content-pack/accounts.md#deleting-an-account). Its sockets on every server then close with 4002, and the close reason is the `reason` that `SESSION_REVOKED` gives on the other routes, such as `logout` or `signed-in-elsewhere` (see [ending sessions](content-pack/accounts.md#ending-sessions)). The client doesn't connect again with that session. After `signed-in-elsewhere` it doesn't sign in again by itself either: it waits until the player taps to. A new socket or ticket of an ended session is refused with 401 `SESSION_REVOKED`.

The account's other sessions keep their sockets, and so does a session that starts later: the servers close only the sessions the revocation lists. How it works:

- A listener of `account.sessions-revoked` asks for after-commit work, which tells every server through the relay which sessions ended, and why: ids and the reason, never a token. At most 100 sessions go in one message. A revocation that rolls back tells nobody.
- A socket reads its session again once it has started to listen for that, before its hello. A session that ended while the socket was being checked and opened, on this server or another, closes it then.
- Such a message may be lost, as every live message may (see below). Each time a server's sockets get `resync`, the server also reads, in one query, the sessions of all its sockets, and closes those that have ended. A session whose row is gone ended with its account's deletion, and closes with `deletion`. That read is background work of the server, like its loops. A read that fails, such as on a busy database, is tried again after a pause that doubles each time from about a second up to 30 seconds, until one works or the server stops; more messages missed meanwhile wait for it, and it checks the sockets open when it runs.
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

When the server stops, it closes every socket with 1012 before it finishes the requests in progress, and ends those that haven't closed a second later, so a socket never holds up the shutdown. A socket that opens while it stops, because its connect was already under way, is closed and ended the same way. A [check of their sessions](#when-its-session-ends) in progress isn't tried again. The server waits for it only after the requests in progress, when it accepts no more connections, and before it closes its database connections.

A server whose pack is [outdated](content-pack/versioning.md#deploying-a-new-pack) closes its sockets the same way as soon as it notices, and stops checking their sessions: it reads nothing more from the database, so it couldn't tell which have ended. It gives no tickets and takes no sockets either (`503 PACK_OUTDATED`), so the clients end up on a server with the new pack. One that reaches an outdated server first tries again.

Maintenance deletes [tickets that expired unused](content-pack/pruning.md#live-tickets).
