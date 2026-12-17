# Live updates

A WebSocket that tells an online player when something changes for them, so that a client doesn't poll. It only rings: the client still reads everything through the HTTP routes, and polling always keeps working without it. The decisions behind it are in [#186](https://github.com/Kertsu/4x-engine/issues/186).

So far this is the relay between servers. The socket itself, and what rings on each topic, come next.

## Between servers

Every server gets what any server publishes, through a relay. A single server uses the same path. The relay is Postgres `LISTEN`/`NOTIFY` on the channel `live_updates`:

- Each server holds **one more connection** than `DATABASE_POOL_SIZE`, outside the pool, for as long as it runs. It listens on it and sends on it, so live messages take no connection from requests. `pg_stat_activity` shows it as `4x-engine live relay`.
- `LISTEN` needs a session of its own. It doesn't work through a pooler in transaction mode, such as PgBouncer with `pool_mode = transaction`: point `DATABASE_URL` at Postgres or at a pooler in session mode.
- When that connection is lost, the server connects again, waiting from half a second up to 30 seconds between tries, and tells its subscribers once it listens again (`onMissed`): what was sent meanwhile is gone.
- It checks every 30 seconds that the connection still answers; one that doesn't counts as lost.
- A message to publish is dropped while the connection is lost, when more than 1,000 wait to be sent, or when sending it fails or its connection is given up while it waits, and when even its doorbell is too large. Each drop is counted, and once the server can send again it sends one notice on the channel that every server, the sender too, passes on to its subscribers as missed, because nobody knows whose message was lost. Each server passes that on at most once every 3 seconds, the last one after the interval, because each one makes every client read again, from a database that may be what is slow. A full queue is logged once each time it fills.
- `NOTIFY` takes less than 8,000 bytes. A message whose JSON is over 7,000 bytes, counted in bytes and not characters, goes out without its `data`, as a doorbell.

A message is published once the action that caused it has committed, never when it rolls back: a listener of a domain event asks for it with `LivePublisher.publishAfterCommit` (see [after commit](conventions.md)). It may be lost, and never fails or slows the action.
