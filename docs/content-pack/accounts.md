# Accounts and sessions

An account is a player. It signs in on a device with a **session**, and each session has two tokens:

- an **access token**, sent as `Authorization: Bearer <access token>` on every request. It works for `ACCESS_TOKEN_TTL_SECONDS` (default 900, 15 minutes).
- a **refresh token**, which the client keeps to itself and sends only to get new tokens. The session lasts `REFRESH_TOKEN_TTL_DAYS` (default 60) after its last refresh.

The access token is signed with `AUTH_SECRET`. Its session is checked on every request, so a session that ends ends its access tokens at once.

These sessions have nothing to do with the [daily sign-in rewards](sign-in.md).

## Creating an account

`POST /accounts { name, deviceLabel? }` creates an account with its first session and returns `{ accountId, accessToken, refreshToken }` (201). `deviceLabel` is what the client calls the device, such as `"Pixel 8"`: up to 64 characters without control characters, trimmed, kept with the session for the player and support. The account and its session are saved together or not at all. This route takes no [`Idempotency-Key`](../getting-started.md#sending-a-request-twice): sent twice, it creates two accounts.

`GET /accounts/me` returns the caller's account: `{ id, createdAt }`.

## When a request is refused

A request that needs a signed-in player and doesn't get one returns 401 with one of these codes. Each tells the client what to do next:

| Code                   | When                                                                                                                                               | The client                                                                                     |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `ACCESS_TOKEN_EXPIRED` | The access token is genuine, but its time is up.                                                                                                   | [Refreshes](#refreshing), then sends the request again.                                        |
| `UNAUTHORIZED`         | No token, or one this server didn't sign: changed, cut short, signed with another secret, or of another kind. Also when its session doesn't exist. | Refreshes once, as the server may have a new `AUTH_SECRET`. If that fails too, signs in again. |
| `SESSION_REVOKED`      | The session was [ended](#ending-sessions). `reason` says why.                                                                                      | Doesn't refresh. Signs in again, but see `signed-in-elsewhere`.                                |

A token is checked in this order, and the first failure answers: its shape, its signature (in constant time), its time, then whether its session exists and isn't revoked. Only a token with a good signature and time costs a read of the database.

## Refreshing

`POST /auth/refresh { refreshToken }` takes no access token, since the client's may have run out. It returns `{ accessToken, refreshToken }`: a new access token, and a new refresh token in place of the one sent, which is now **spent**. The session then lasts `REFRESH_TOKEN_TTL_DAYS` from now. Refreshing never ends another session.

| Answer                      | When                                                                                                                    | The client                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 200                         | The token is the session's current one.                                                                                 | Keeps both new tokens, and forgets the old.                       |
| 401 `INVALID_REFRESH_TOKEN` | The token was never issued, or would have expired by now anyway. Nothing changes.                                       | Signs in again.                                                   |
| 401 `SESSION_EXPIRED`       | The token is current, but the session wasn't refreshed for `REFRESH_TOKEN_TTL_DAYS`. It expires at that moment exactly. | Signs in again.                                                   |
| 401 `SESSION_REVOKED`       | The session was ended, or this request ends it, with `reason: "refresh-reuse"`, because the token was spent.            | Signs in again.                                                   |
| 400 `BAD_REQUEST`           | The body has no `refreshToken` text of at most 512 characters.                                                          | Has a bug.                                                        |
| 503 `SERVER_BUSY`           | Nothing was changed: the work hit a limit or didn't reach the database.                                                 | Sends the same token again after `Retry-After`.                   |
| 500 `INTERNAL`              | The connection was lost while saving, so the token may or may not be spent.                                             | Sends the same token once more: it works, or it ends the session. |

**A spent token ends its session.** A spent token is sent again either because it was stolen and someone else refreshed with it, or because the answer to a refresh was lost. The server can't tell these apart, so either way it revokes the session (`refresh-reuse`), and whoever holds the newer tokens is signed out too. That means: if the answer to a refresh doesn't arrive, the session is lost, and so is it when two refreshes with the same token race. A client sends one refresh at a time and saves the new tokens before it uses them. After a lost answer it may send the old token once more: that works if the first refresh wasn't saved, and if it was, the session is lost either way and the client signs in again. This route takes no [`Idempotency-Key`](../getting-started.md#sending-a-request-twice): its answer is a pair of tokens, which is never saved.

Only a token the session really had counts as spent. A refresh token is `<session id>.<secret>`, and the server keeps the SHA-256 of each secret a session has spent (`spent_refresh_tokens`) until that token would have expired on its own: `REFRESH_TOKEN_TTL_DAYS` after it was issued. A made-up token, also one that names a real session, matches nothing and changes nothing. So does a spent token that old: it would be refused as expired anyway. Each refresh adds one such row.

Refreshes of one session take turns: each locks the session's row (`for update`) before it looks at the token, so two at once can't both win, and a refresh and a logout at once leave the session ended. A refresh locks nothing else, and never the account.

A server whose clock is a little behind another's doesn't move a session's last refresh back: the later of the two times counts.

## One device at a time

An account has at most `MAX_SESSIONS_PER_ACCOUNT` sessions at once (default 1). A new session, for now only that of a new account, revokes the account's other sessions past the limit: with a limit of 1 all of them (`signed-in-elsewhere`), above it the oldest by when they started (`session-cap`), so that the new one and the newest others make up the limit. A session that has expired takes no place: it is revoked whenever another session starts, however new it is. Refreshing never revokes another session.

New sessions of one account take turns: each locks the account's row first, so two at once, also on two servers, never leave more than the limit.

## Ending sessions

`POST /auth/logout` ends the caller's session, and `POST /auth/sign-out-everywhere` every session of the caller's account, its own too. Both return 204, and from then on every request with a token of an ended session returns 401 `SESSION_REVOKED` with `{ reason }`: the session is read on every request, so nothing waits for an access token to run out.

| `reason`              | The session ended because                                                                |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `logout`              | its device logged out.                                                                   |
| `sign-out-everywhere` | a device of the account signed out everywhere.                                           |
| `signed-in-elsewhere` | the account signed in on another device, with a [limit](#one-device-at-a-time) of 1.     |
| `session-cap`         | the account signed in on another device, and this session was the oldest past the limit. |
| `refresh-reuse`       | a [spent refresh token](#refreshing) was sent.                                           |

After `signed-in-elsewhere` a client must not sign in again on its own: the other device would do the same, and the two would take the account from each other forever. It shows something like "Signed in on another device. Reconnect on this device", and signs in again only when the player taps it.

A session that has ended never works again, and keeps the reason it ended with first. Neither route takes an [`Idempotency-Key`](../getting-started.md#sending-a-request-twice): a second copy, sent because the answer to the first was lost, finds the session ended and gets `SESSION_REVOKED` with the reason of the first, which tells the client that the first one worked.

Every way a session ends goes through one method, `SessionService.revokeSessions`, in the transaction that ends it: it takes the account, the session ids or "all", and the reason. To end all of them it locks the account's row first, so a session that starts at the same time either ends too or starts after.

## Tokens

An access token is `<payload>.<signature>`, both base64url without padding. The payload is the JSON of `{ accountId, sessionId, exp }`, `exp` in whole seconds since 1970. The signature is an HMAC-SHA256 with `AUTH_SECRET` of `access-token-v1.` followed by the payload as sent. The name of the kind is signed with it, so a later kind of token signed with the same secret can never pass for an access token. A client needn't read the payload. The token works while the server's clock is before `exp`, and not at `exp` itself.

A refresh token is `<session id>.<secret>`, the secret being 32 random bytes in base64url. The database keeps only the SHA-256 of the secret, so a copy of the database holds no token that works.

## What is kept

A session is one row, and each refresh adds a row with the hash of the token it spent. [Maintenance](pruning.md#sessions) deletes a session, and its spent tokens, once it was last refreshed more than `REFRESH_TOKEN_TTL_DAYS` and its margin ago, and a spent token once it was issued that long ago. So there are at most as many sessions as were started or refreshed in the last 60 days and a margin, and at most as many spent tokens as there were refreshes then: a client that refreshes when its access token runs out adds about 4 an hour of play.

## Changing the settings

- A new `AUTH_SECRET` ends every access token at once (401 `UNAUTHORIZED`), but no session: the refresh tokens don't depend on it, so a client refreshes and goes on. All servers need the same secret: one with another refuses the tokens the others sign, so give it to all of them at once.
- A shorter `ACCESS_TOKEN_TTL_SECONDS` applies to the access tokens issued from then on.
- A lower `MAX_SESSIONS_PER_ACCOUNT` leaves the sessions of each account as they are until the account starts a new one, which revokes all past the new limit.
- `REFRESH_TOKEN_TTL_DAYS` counts from each session's last refresh whenever it is read, so a lower one expires at once every session that wasn't refreshed for that long, and a higher one gives every session more time.

## Cost

Checking a request's session is one read of the session by its id, in a short transaction of its own (3 round trips: begin with the time limits, the read, commit), on a connection that it gives back before the request's own work takes one, so a request never holds two. That read doesn't wait for the work lock, so maintenance that runs alone doesn't hold it up. When no connection comes free within `DATABASE_CONNECTION_TIMEOUT_SECONDS`, the request returns [503 `SERVER_BUSY`](../getting-started.md#busy-server). A request reads its session once, however often its route asks who sent it. A server that is stopping finishes the requests in progress, their session checks with them, before it closes its connections.
