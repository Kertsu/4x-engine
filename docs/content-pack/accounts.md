# Accounts and sessions

An account is a player. It signs in on a device with a **session**, and each session has two tokens:

- an **access token**, sent as `Authorization: Bearer <access token>` on every request. It works for `ACCESS_TOKEN_TTL_SECONDS` (default 900, 15 minutes).
- a **refresh token**, which the client keeps to itself.

The access token is signed with `AUTH_SECRET`. Its session is checked on every request, so a session that ends ends its access tokens at once.

These sessions have nothing to do with the [daily sign-in rewards](sign-in.md).

## Creating an account

`POST /accounts { name, deviceLabel? }` creates an account with its first session and returns `{ accountId, accessToken, refreshToken }` (201). `deviceLabel` is what the client calls the device, such as `"Pixel 8"`: up to 64 characters without control characters, trimmed, kept with the session for the player and support. The account and its session are saved together or not at all. This route takes no [`Idempotency-Key`](../getting-started.md#sending-a-request-twice): sent twice, it creates two accounts.

## When a request is refused

A request that needs a signed-in player and doesn't get one returns 401 with one of these codes:

| Code                   | When                                                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACCESS_TOKEN_EXPIRED` | The access token is genuine, but its time is up.                                                                                                   |
| `UNAUTHORIZED`         | No token, or one this server didn't sign: changed, cut short, signed with another secret, or of another kind. Also when its session doesn't exist. |

A token is checked in this order, and the first failure answers: its shape, its signature (in constant time), its time, then its session. Only a token with a good signature and time costs a read of the database.

## Tokens

An access token is `<payload>.<signature>`, both base64url without padding. The payload is the JSON of `{ accountId, sessionId, exp }`, `exp` in whole seconds since 1970. The signature is an HMAC-SHA256 with `AUTH_SECRET` of `access-token-v1.` followed by the payload as sent. The name of the kind is signed with it, so a later kind of token signed with the same secret can never pass for an access token. A client needn't read the payload. The token works while the server's clock is before `exp`, and not at `exp` itself.

A refresh token is `<session id>.<secret>`, the secret being 32 random bytes in base64url. The database keeps only the SHA-256 of the secret, so a copy of the database holds no token that works.

A new `AUTH_SECRET` ends every access token at once (401 `UNAUTHORIZED`), but no session: the refresh tokens don't depend on it. A shorter `ACCESS_TOKEN_TTL_SECONDS` applies to the tokens issued from then on.

## Cost

Checking a request's session is one read of the session by its id, in a short transaction of its own (3 round trips: begin with the time limits, the read, commit), on a connection that it gives back before the request's own work takes one, so a request never holds two. That read doesn't wait for the work lock, so maintenance that runs alone doesn't hold it up. When no connection comes free within `DATABASE_CONNECTION_TIMEOUT_SECONDS`, the request returns [503 `SERVER_BUSY`](../getting-started.md#busy-server). A request reads its session once, however often its route asks who sent it. A server that is stopping finishes the requests in progress, their session checks with them, before it closes its connections.
