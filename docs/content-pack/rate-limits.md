# Limits per account

Each account may call the game's routes only so fast, so that a script or a flood can't take an unfair share of what all players share. These are the operator's settings, not the pack's. Signing in has [limits per address](accounts.md#limits-per-address) of its own.

## Settings

| Variable                       | Default | Is                                                                        |
| ------------------------------ | ------- | ------------------------------------------------------------------------- |
| `RATE_LIMIT_WRITES_PER_SECOND` | 10      | Writes an account may send a second, on average; 0 for no limit on writes |
| `RATE_LIMIT_WRITES_BURST`      | 20      | Writes an account may send at once                                        |
| `RATE_LIMIT_READS_PER_SECOND`  | 20      | Reads an account may send a second, on average; 0 for no limit on reads   |
| `RATE_LIMIT_READS_BURST`       | 40      | Reads an account may send at once                                         |

Each is a whole number: per second from 0 to 1000, a burst from 1 to 1,000,000. Anything else stops the boot.

## What they mean

**Two budgets.** A read is a `GET` (or `HEAD`), and a write any other method. Each account has one budget for each, across all the game's routes together: a route has no budget of its own. Reads and writes don't take from each other.

**A budget is a bucket.** It holds up to the burst, and starts full. Each request takes one, and the bucket fills again by per second, one every `1 / per second` seconds, up to the burst. So with the defaults an account may send 20 writes at once, then 10 a second, one every 100 milliseconds; and in any `t` seconds at most `20 + 10 × t`. An account that pauses for 2 seconds has its whole burst again.

**Over the budget**, a request gets `429 RATE_LIMITED`, with `Retry-After` in whole seconds, rounded up, and the same body as any other error. It is refused as it arrives, before its body is read, and before any work on the database, and changes nothing. Sent again after `Retry-After`, it gets through, unless the same account used the room meanwhile from another device.

**Whose budget.** A request counts against the account its access token names. The server reads that from the token's signature alone, without the database, so a flood costs it no query. A guest is an account like any other. Players behind one address (a carrier's, a school's) each have their own budget. A request without a token, or with one this server didn't sign (forged, cut short, signed with another secret), counts against its address instead, the same [address](accounts.md#limits-per-address) the limits on signing in count, with the same budgets: all of an address's requests without such a token share one.

**An expired token.** A genuine token whose time is up still names its account, and counts against it, but in budgets of their own beside the account's, with the same sizes: one for writes and one for reads per account, however many old tokens it has. So a neighbour who floods the address can't turn a player's `401 ACCESS_TOKEN_EXPIRED`, which makes the client refresh, into a 429; and whoever holds an old token, leaked or kept by a client that doesn't refresh, can use up only those budgets, never what the account's valid tokens have.

**A revoked session.** A token whose session was revoked, by a logout, a sign-in elsewhere or a [ban](accounts.md#bans), still names its account until its time is up (`ACCESS_TOKEN_TTL_SECONDS`, 15 minutes by default). So it counts against that account, and within the budget gets `401 SESSION_REVOKED`, which costs the server one read of the session, as before. Over the budget it gets 429 and costs nothing. Whoever still holds such a token can use up the account's budget until then, as a stolen token that works could.

**Not counted:** the routes under `/auth/` and `POST /accounts`, which have [limits per address](accounts.md#limits-per-address); the operators' routes under `/admin/` and `/maintenance/`, which take a token of their own; the stores' notifications under `/webhooks/`, which come from no account; and `/health` and `/ready`, which a load balancer must always reach. A path with no route isn't counted either.

**A warning in the log.** The first refusal of an account in a minute logs a warning, `account rate limited`, with `accountId`, `budget` (`writes` or `reads`), `expiredToken` (whether the token's time was up) and `route` (its method and pattern, such as `PATCH /bases/:baseId/profile`), and nothing else about the player. The other refusals of that minute, with a valid or an expired token, log nothing beyond the lines Fastify logs for every request, and an address's refusals no warning at all. Nobody is banned for it: an honest app that retries too fast would be caught.

## What a client can send

The game has 32 routes a player reads with `GET`, 21 of them per base. Loading all of them for one base at once fits the burst of 40 reads; loading them for two bases at once (53) doesn't, and the rest get 429. More than 20 single claims, or other writes, sent at once get 429 too. A client that polls may send up to 20 reads a second in all, across all of its screens. Space requests out, or batch them, and honour `Retry-After`.

## Several servers

Each server counts in its own memory, and starts with full buckets when it restarts. Behind a load balancer that spreads one account's requests over N servers, the account may send up to N times each budget: N times the burst at once, and N times the rate. That is accepted (#194): the limit is for floods, which one server's share already holds back, and a store the servers share may come later. Divide the settings by N where it matters.

**Memory.** Each budget keeps at most 50,000 accounts, accounts' expired tokens and addresses whose bucket isn't full; a full one is forgotten, as it is as good as new. Past that, the one used least recently is forgotten, and starts again with a full bucket. So a stranger with more accounts or addresses than that loosens the budgets, but never fills the server's memory.

## When to change them

- Raise them, or set one to 0, for a load test from one machine, or when an honest client gets 429 in normal play.
- Lower them when one account's requests take too much of a server.
- The warnings show which accounts hit the budgets, and on which routes.
