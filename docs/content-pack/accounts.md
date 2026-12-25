# Accounts and sessions

An account is a player. It signs in on a device with a **session**, and each session has two tokens:

- an **access token**, sent as `Authorization: Bearer <access token>` on every request. It works for `ACCESS_TOKEN_TTL_SECONDS` (default 900, 15 minutes).
- a **refresh token**, which the client keeps to itself and sends only to get new tokens. The session lasts `REFRESH_TOKEN_TTL_DAYS` (default 60) after its last refresh.

The access token is signed with `AUTH_SECRET`. Its session is checked on every request, so a session that ends ends its access tokens at once.

A player signs in with an **identity**: a way to prove who they are, such as a secret their device keeps, or a Google or Apple account. An account can have several, one of each provider, and each one signs in to it.

These sessions have nothing to do with the [daily sign-in rewards](sign-in.md).

## Creating an account

A player gets an account by [signing in](#signing-in) with an identity no account has yet.

`POST /accounts { deviceLabel? }` creates an account with its first session, but without any identity, and returns `{ accountId, accessToken, refreshToken }` (201). It is for development and tests, and works only on a server with `DEV_AUTH=true` (see [getting started](../getting-started.md#setup)). Elsewhere it returns 403 `DEV_AUTH_OFF`, whatever the body, and saves nothing. An account has no name: its bases have [profiles](profiles.md). `deviceLabel` is what the client calls the device, such as `"Pixel 8"`: up to 64 characters without control characters, trimmed, kept with the session for the player and support. The account and its session are saved together or not at all. This route takes no [`Idempotency-Key`](../getting-started.md#sending-a-request-twice): sent twice, it creates two accounts. Each one uses up a place of its address's [new accounts](#limits-per-address), and 429 `RATE_LIMITED` refuses it when none is left.

`GET /accounts/me` returns the caller's account: `{ id, createdAt, identities: [{ provider, linkedAt }], deletesAt }`, its identities oldest first, and `deletesAt` the date of its [deletion](#deleting-an-account) while one waits, null otherwise. It never shows what an identity's provider knows the player by.

## Signing in

`POST /auth/sign-in { provider, credential, deviceLabel? }` takes no access token. `provider` names an [identity provider](#identity-providers) of the server, and `credential` is whatever that provider takes. When the identity belongs to an account, it starts a session of that account and returns `{ accountId, accessToken, refreshToken }` (200). When it belongs to none, it creates an account with that identity, and its first session, and returns the same (201): the account, its identity and its session are saved together or not at all. `deviceLabel` is as for `POST /accounts`. Like any new session, it ends the account's others past the [limit](#one-device-at-a-time): with the default of 1, the device that signed in before gets `SESSION_REVOKED` with `signed-in-elsewhere`, and [`account.sessions-revoked`](#other-features-hear-of-it) names the sessions it ended. A sign-in that ends none, such as a first one, publishes nothing.

| Answer                              | When                                                                                                                                                                                             | The client                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| 200                                 | The identity's account signed in.                                                                                                                                                                | Keeps the tokens.                                                                                        |
| 200 with `pendingDeletion`          | The identity's account signed in, and its [deletion](#deleting-an-account) waits: `{ code: "ACCOUNT_PENDING_DELETION", deletesAt }`.                                                             | Keeps the tokens, and asks the player whether to keep the account.                                       |
| 201                                 | A new account was created with the identity.                                                                                                                                                     | Keeps the tokens. The player has no base yet.                                                            |
| 400 `UNKNOWN_IDENTITY_PROVIDER`     | The server has no provider of that name.                                                                                                                                                         | Has a bug, or the server isn't set up for the provider.                                                  |
| 401 `INVALID_CREDENTIAL`            | The provider refused the credential: malformed, too weak, forged or expired. Nothing changes.                                                                                                    | Gets a new credential, or for a guest, has a bug.                                                        |
| 403 `ACCOUNT_BANNED`                | The identity's account is [banned](#bans), with `until` (null: for good) and `reasonCode`. Nothing changes.                                                                                      | Tells the player, and doesn't try again before `until`.                                                  |
| 400 `BAD_REQUEST`                   | `provider` isn't a lowercase name of at most 32 characters, or there is no `credential`.                                                                                                         | Has a bug.                                                                                               |
| 503 `IDENTITY_PROVIDER_UNAVAILABLE` | The provider couldn't be asked whether the credential is valid, as when [Google's or Apple's keys](#google-and-apple) can't be fetched. Nothing changes.                                         | Sends the same request again after `Retry-After`, with a new credential if this one has expired by then. |
| 413                                 | The body is larger than 16 KiB.                                                                                                                                                                  | Has a bug.                                                                                               |
| 503 `SERVER_BUSY`                   | Nothing was changed.                                                                                                                                                                             | Sends the same request again after `Retry-After`.                                                        |
| 429 `RATE_LIMITED`                  | The address sent too many requests to these routes this minute, or the identity is new and the address created too many accounts this hour ([limits](#limits-per-address)). Nothing was changed. | Sends the same request again after `Retry-After`.                                                        |
| 500 `INTERNAL`                      | The connection was lost while saving, so the account and session may or may not exist.                                                                                                           | Sends the same request again.                                                                            |

Neither an answer, a log line nor an analytics row ever repeats a credential, and the database keeps none: an identity is kept as its provider and **subject**, what the provider knows the player by. An email a provider gives is not kept.

**A lost answer.** This route takes no [`Idempotency-Key`](../getting-started.md#sending-a-request-twice), since its answer is tokens, which are never saved. A client whose answer was lost sends the same request again: the identity now belongs to the account the first one created or signed in to, so the second signs in to that account, with a new session, which ends the first one's as signed in elsewhere. Nobody holds the first one's tokens, so nobody notices. The second answer is 200 even if the first created the account. Two sign-ins at once with an identity no account has, also on two servers, create one account: the second waits for the first's identity, and then signs in to its account. Both get tokens; the second session ends the first, as with any two devices.

What a stranger learns from this route: whether a credential is valid, and nothing about an account they don't hold the credential of. The refusals come in this order, and the first answers: the address's [limit of requests](#limits-per-address), an unknown provider, a credential the provider refuses, then a ban. So only the holder of a credential learns that its account is banned. A guest's subject can't be guessed (see below), so answering 201 or 200 tells only the holder whether the account is new.

**Limited per address.** A script can't fill the database with empty accounts from one address: each address may create `AUTH_NEW_ACCOUNTS_PER_HOUR_PER_IP` accounts an hour, and send `AUTH_REQUESTS_PER_MINUTE_PER_IP` requests a minute to this route and the others under `/auth/` (see [limits per address](#limits-per-address)). Nothing else is open: a guest's secret can't be guessed, however often one tries.

### Guests

A player starts as a **guest**: the provider `guest`, on every server. Its credential is a secret that the device makes once and keeps:

1. **Make it** on the first start of the app: 32 bytes from the platform's secure random generator (`SecRandomCopyBytes`, `SecureRandom`, `crypto.getRandomValues`), as base64url without padding: 43 characters of `A–Z a–z 0–9 - _`. A longer one, up to 96 bytes (128 characters), works too.
2. **Keep it** where it outlives an update of the app and isn't backed up to other devices: the Keychain on iOS (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`), the Keystore-backed encrypted preferences on Android. Never in plain files, logs or analytics, and never send it anywhere but `/auth/sign-in` and `/auth/link`.
3. **Sign in** with `{ "provider": "guest", "credential": "<the secret>" }` whenever the app has no session that works: the first time, after `SESSION_EXPIRED`, and when the player taps "Reconnect" after `signed-in-elsewhere`. The same secret always reaches the same account.

The server refuses with `INVALID_CREDENTIAL` a secret that isn't base64url (with `+`, `/` or `=` it is base64), that has fewer than 32 or more than 96 bytes, that isn't spelled the one way its bytes are (the unused bits of the last character must be 0, as every encoder writes them), and one with fewer than 16 different byte values, which no random generator makes: 32 random bytes have about 30. It keeps only the SHA-256 of the secret, in hex, as the subject, so the database holds nothing to sign in with.

**When the app is deleted**, the secret goes with it on Android. The iOS Keychain may keep it, but Apple doesn't promise that, so a client can't count on it. A guest that has linked nothing else then can't reach its account again: the account and its bases stay, but nobody can sign in to them. So a client asks a guest to link an account of a store before that matters, such as before a purchase or after a few days of play. An account that has linked one signs in with it on a new device, and makes and keeps a new guest secret there, which it may link too, in place of the old one (unlink `guest`, then link the new one).

### Linking and switching

`POST /auth/link { provider, credential }` links another identity to the caller's account: then it signs in to that account too. It takes an access token and an [`Idempotency-Key`](../getting-started.md#sending-a-request-twice), and returns the account's identities, `{ identities: [{ provider, linkedAt }] }`; a repeat with the same key gets them as they are then. An account has one identity of each provider:

| Answer                              | When                                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 200                                 | Linked, or the account had this identity already, which changes nothing.                               |
| 409 `IDENTITY_IN_USE`               | The identity belongs to another account. With `account`, what anybody could see of it in game (below). |
| 409 `PROVIDER_ALREADY_LINKED`       | The account has another identity of this provider. Unlink that one first.                              |
| 400 `UNKNOWN_IDENTITY_PROVIDER`     | As for sign-in.                                                                                        |
| 401 `INVALID_CREDENTIAL`            | As for sign-in. Nothing changes.                                                                       |
| 503 `IDENTITY_PROVIDER_UNAVAILABLE` | As for sign-in. Nothing changes.                                                                       |

Accounts are never merged. When the player links an identity that already has an account, as when they played on another phone before, `IDENTITY_IN_USE` carries `account: { createdAt, bases: [{ world: { id, number, name }, name, level }] }`, so the client can show "This Google account already has a base, Rivertown, level 12 in World 3. Switch to it?" That is all it tells: when the account was created, and each base's world, name and level, which other players see in game too. Never an account or base id, an email, or the account's other identities. `level` is the level of the building the pack names as [`profile.levelBuildingId`](profiles.md), as last saved, or null without one. To **switch**, the client signs in with the same credential, keeps the new tokens and logs out of the session it had. From then on it signs in with that identity: the device's guest secret still reaches the account it left, which keeps its identities and stays as it is.

Two links of one identity to two accounts at once, also on two servers, link it once: the second waits for the first, and gets `IDENTITY_IN_USE`.

### Unlinking

`DELETE /auth/identities/:provider` removes the caller's identity of that provider. It takes an access token and an `Idempotency-Key`, and returns the identities left, as linking does. Without the account's identity of that provider it returns 404 `IDENTITY_NOT_LINKED`. The account's last identity returns 409 `LAST_IDENTITY` unless the request says `?confirm=true`: without an identity, nobody can sign in to the account once its sessions end. The client warns the player, and sends `confirm=true` only when they choose to go on. The sessions of the account go on either way. The identity can then sign in again, to a new account of its own.

Linking, unlinking and signing in to an account take turns: each locks the account's row first, and so does a [ban](#bans). So two unlinks at once can't both see an identity left and remove the last two, and a sign-in that read an identity being unlinked reads it again once the unlink is done.

### Identity providers

Each provider is a small adapter of the `IdentityProvider` port in core, `verify(credential) → { provider, subject, email? }`, which throws `INVALID_CREDENTIAL` for a credential that proves nothing. The server registers each under its name, as it does [receipt providers](receipts.md): core knows none of them, and a new one is a new adapter, not a change of the rules above.

| Provider | On                                     | Credential                                                                                        |
| -------- | -------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `guest`  | every server                           | the device's [secret](#guests).                                                                   |
| `fake`   | `IDENTITY_FAKE=true`, never production | `{ subject, email? }`: whoever it names, believed. For development and tests, like `DEV_AUTH`.    |
| `google` | `GOOGLE_CLIENT_IDS` set                | the ID token of Sign in with Google, as it is: a text. See [Google and Apple](#google-and-apple). |
| `apple`  | `APPLE_CLIENT_IDS` set                 | the identity token of Sign in with Apple, as it is: a text.                                       |

The boot refuses `IDENTITY_FAKE=true` with `NODE_ENV=production`, as it refuses `DEV_AUTH=true`. A provider that is off answers `UNKNOWN_IDENTITY_PROVIDER`.

### Google and Apple

A player signs in with their Google or Apple account: the client gets an **ID token** from the platform's sign-in (a JWT the provider signed, for the game, which says who the player is), and sends it as the credential, such as `{ "provider": "apple", "credential": "eyJraWQi..." }`. The same Google or Apple account always reaches the same game account: the subject is the token's `sub`, which the provider never changes for the same person and developer. Nothing else is taken from the token. The email and name in it are neither kept nor logged, and the token is never kept.

**What the server checks**, and refuses with `INVALID_CREDENTIAL` when one fails:

- the signature, by one of the keys the provider publishes ([Google's](https://www.googleapis.com/oauth2/v3/certs), [Apple's](https://appleid.apple.com/auth/keys)), with RS256 only: a token can't choose another algorithm, or none;
- the issuer, exactly: `https://accounts.google.com` or `accounts.google.com` for Google, `https://appleid.apple.com` for Apple;
- the audience: every entry of `aud` must be one of the game's client ids, and so must `azp` when the token has one. A token with more than one audience must have an `azp`;
- the time, by the server's clock: `exp` not past and `iat` (and `nbf`, if any) not ahead, each within **2 minutes**, for clocks that differ a little;
- `sub`, a text of 1 to 255 characters. A token over 8 KiB isn't read.

**The client ids** say which apps' tokens the server takes: tokens for other apps, also another developer's, are refused. List every one the game's clients use, separated by commas:

| Client                                            | Its token's `aud` (and `azp`)                                                                       | List in                                                                                                                                |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Android, Sign in with Google (Credential Manager) | the **web** client id, which the app passes as its server client id; `azp` is the Android client id | `GOOGLE_CLIENT_IDS`: the web client id and every Android client id (one for each signing certificate: debug, upload, Play app signing) |
| iOS, Google Sign-In                               | the iOS client id; with a server client id set, that one, and `azp` the iOS client id               | `GOOGLE_CLIENT_IDS`: the iOS client id, and the web one if the app sets it                                                             |
| Web, Sign in with Google                          | the web client id                                                                                   | `GOOGLE_CLIENT_IDS`                                                                                                                    |
| iOS, Sign in with Apple                           | the app's bundle id                                                                                 | `APPLE_CLIENT_IDS`                                                                                                                     |
| Web or Android, Sign in with Apple                | the Services ID                                                                                     | `APPLE_CLIENT_IDS`                                                                                                                     |

Google's client ids are in the Google Cloud console of the game's project, under APIs & Services, Credentials, and look like `1234-abc.apps.googleusercontent.com`. Apple's are in the Apple Developer account, under Certificates, Identifiers & Profiles: the App ID with the Sign in with Apple capability, and a Services ID for the web.

**The provider's keys** are fetched once and kept as long as the provider's answer says (`Cache-Control: max-age`, at least a minute and at most a day). A token signed by a key they don't have fetches them again, as when the provider has added one, but not more than once a minute, so made-up tokens can't make the server call Google or Apple all day. When the keys can't be fetched within 5 seconds, sign-ins answer `503 IDENTITY_PROVIDER_UNAVAILABLE`, and the server logs why, once a minute at most. Keys that have expired are still used for up to a day while new ones can't be fetched; a token signed by another key then answers 503 as well, since it may be valid. The server waits for the keys before it touches the database, so a slow provider holds no connection.

**A copied token can take the identity for good.** A token isn't tied to one request or one device, and the server can't tell a copy from the original. Whoever copies one, from a device, a log or a proxy, can until its `exp`:

- **sign in** to the owner's game account, if it has one, which ends the owner's session as signed in elsewhere;
- **link** it to an account of their own, if no game account has that Google or Apple identity yet. The link outlasts the token: from then on the owner's own sign-ins with that Google or Apple account land in the copier's account, and the owner can't link it anywhere else (`IDENTITY_IN_USE`). Nothing in the game undoes that but the copier unlinking it.

What a game can do about it:

- send the token only to `/auth/sign-in` and `/auth/link`, over HTTPS, as soon as the platform hands it over, and never log, cache or forward it;
- have the player link Google or Apple early, on their first device, so their identity has its game account before anybody could link a copy.

A one-use **nonce** would close both: the server hands each sign-in a value that the provider writes into the token, and takes the token only with that value, once. It isn't built yet.

**Apple sends the name and email only the first time** a player signs in to the game with Apple, to the app, and not again. The engine keeps neither, so a game that wants a name asks the player in game, as for any [profile](profiles.md).

**App Store guideline 4.8.** An iOS app that lets players sign in with Google must also offer a sign-in that collects no more than name and email, lets the player hide their email, and doesn't track them without consent. Sign in with Apple is one, so a game that turns `google` on for iOS turns `apple` on too.

**Deleting an account** will have to tell Apple too: Apple asks a game to revoke a player's Apple tokens when it deletes their account. That belongs to account deletion (#185), which this server doesn't have yet.

## Limits per address

The routes under `/auth/` and `POST /accounts` need no account, so they are where a stranger starts. Each address has two limits on them, which every server keeps in its own memory:

| Variable                            | Default | Counts                                                                                                              |
| ----------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------- |
| `AUTH_REQUESTS_PER_MINUTE_PER_IP`   | 30      | The requests to those routes, whatever they ask and however they end.                                               |
| `AUTH_NEW_ACCOUNTS_PER_HOUR_PER_IP` | 20      | The accounts created: by a sign-in with an identity no account has, or by `POST /accounts` on a development server. |

Each is a whole number, and 0 turns it off. A request over either gets `429 RATE_LIMITED`, with `Retry-After` in whole seconds, and the same body as any other error. It changes nothing.

**An address** is an IPv4 address as it is, also in its IPv6 form (`::ffff:203.0.113.5` is `203.0.113.5`), and an IPv6 address by its first 64 bits, since one home or phone has all the addresses of its /64. So whoever holds a /48, as some providers give a home, has 65,536 budgets. Which address a request comes from is the connection's, unless the server [trusts a proxy](../getting-started.md#behind-a-proxy).

**Windows.** An address's minute starts with its first request, and its hour with its first new account. When the window ends, the address has its whole limit again, so `Retry-After` is the time left of the window, rounded up: a client that waits that long gets through, unless others at the same address use the room first. An address can get up to twice a limit within a short time, across the end of one window and the start of the next. The windows run by the server's clock.

**Requests** are counted when they arrive, before the server reads their body. A refused one touches no database, and logs nothing but the lines Fastify logs for every request.

**New accounts.** A sign-in takes a place before it starts, and keeps it only if it creates an account. One that signs in to an account that has the identity gives it back, and so does one that fails or is refused, one that runs again after another created the account meanwhile, and a lost answer sent again, which signs in to the account the first created. A connection lost while the account is saved gives the place back too, even though the account may exist. With no place left, a sign-in still signs in to an account that has the identity: it reads the identity in a short transaction that waits for no lock, and refuses an identity without an account before it locks or writes anything. That read is the only database work a refused sign-in costs. While other sign-ins of the address run, they hold places, so a new account may be refused for a moment when the last places are held by sign-ins that turn out to need none. Its `Retry-After` is then the rest of the hour, up to 3600 seconds, although a place may come free much sooner.

Places are taken in memory before any work starts, so two sign-ins at once can't both take the last place: one server never creates more accounts per address and hour than its limit.

**Several servers** count each for itself, as does a server that restarted. Behind a load balancer that spreads an address's requests over N servers, an address may create up to N times `AUTH_NEW_ACCOUNTS_PER_HOUR_PER_IP` accounts an hour, and send N times the requests. Divide the limits by N where that matters. A store the servers share may come later.

**Memory.** Each limit keeps at most 50,000 addresses, about 10 MB. When all of their windows still run, the one that started first is forgotten, and that address starts again with its whole limit. So a stranger with more addresses than that within a window loosens the limits, but never fills the server's memory.

**When to change them.** Mobile networks, schools and offices put many players behind one IPv4 address, sometimes thousands. Refreshes count too: about 450 players playing at once behind one address fill 30 requests a minute with refreshes alone, and one client that sends a request every 2 seconds keeps everybody at its address out of signing in and refreshing for as long as it goes on. A player who keeps playing refreshes about 4 times an hour and signs in rarely, so 30 requests a minute and 20 new accounts an hour hold back a script, but can hold back real players who share an address:

- Raise them, or turn them off, when players report 429 on sign-in from one network: a launch, an event where everyone shares one Wi-Fi, a country where one carrier puts most players behind few addresses.
- Raise them for testing from one machine, as a load test does.
- Lower `AUTH_NEW_ACCOUNTS_PER_HOUR_PER_IP` when empty accounts pile up from a few addresses.
- Leave them on behind a proxy only with [`TRUST_PROXY`](../getting-started.md#behind-a-proxy) set. Otherwise every player has the proxy's address, and one busy minute refuses everybody.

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

| Answer                      | When                                                                                                                                | The client                                                                 |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 200                         | The token is the session's current one, or a [retry](#a-lost-answer) of the last one used, within 30 seconds of its first use.      | Keeps both new tokens, and forgets the old.                                |
| 401 `INVALID_REFRESH_TOKEN` | The token was never issued, or would have expired by now anyway. Nothing changes.                                                   | Signs in again.                                                            |
| 401 `SESSION_EXPIRED`       | The token is current, but the session wasn't refreshed for `REFRESH_TOKEN_TTL_DAYS`. It expires at that moment exactly.             | Signs in again.                                                            |
| 401 `SESSION_REVOKED`       | The session was ended, or this request ends it, with `reason: "refresh-reuse"`, because the token was spent and isn't a retry.      | Signs in again.                                                            |
| 403 `ACCOUNT_BANNED`        | The token is one the session had, current, retried or spent, and its account is [banned](#bans): `{ until, reasonCode }`.           | Tells the player, as for a sign-in.                                        |
| 400 `BAD_REQUEST`           | The body has no `refreshToken` text of at most 512 characters.                                                                      | Has a bug.                                                                 |
| 503 `SERVER_BUSY`           | Nothing was changed: the work hit a limit or didn't reach the database.                                                             | Sends the same token again after `Retry-After`.                            |
| 429 `RATE_LIMITED`          | The address sent too many requests to the routes under `/auth/` this minute ([limits](#limits-per-address)). The token isn't spent. | Sends the same token again after `Retry-After`.                            |
| 500 `INTERNAL`              | The connection was lost while saving, so the token may or may not be spent.                                                         | Sends the same token again at once: it works either way within 30 seconds. |

**A spent token ends its session, but for a retry.** A spent token is sent again either because it was stolen and someone else refreshed with it, or because the answer to a refresh was lost. The server can't tell these apart. So it allows one thing: the token whose use issued the session's current one may be sent again within 30 seconds of that first use (`REFRESH_RETRY_SECONDS`, not a setting). Any other spent token revokes the session (`refresh-reuse`), and whoever holds the newer tokens is signed out too. This route takes no [`Idempotency-Key`](../getting-started.md#sending-a-request-twice): its answer is a pair of tokens, which is never saved.

### A lost answer

When the answer to a refresh doesn't arrive, the client sends the same refresh token again, at once. Within 30 seconds of its first use, and as long as no token issued after it has been used, that retry gets a new pair. The database keeps only hashes, so it can't give back the first pair: the retry's pair becomes the current one, and the first pair counts as spent at once, although nobody used it. A retry whose answer is lost too can be sent again the same way. The 30 seconds count from the first use, as the first server saved it, and a retry never moves them on.

| Sent                                                        | Answer                                    |
| ----------------------------------------------------------- | ----------------------------------------- |
| The current token                                           | New tokens                                |
| The token used last, within 30 seconds of its first use     | New tokens; the pair before them is spent |
| The token used last, 30 seconds or more after its first use | `SESSION_REVOKED`, `refresh-reuse`        |
| A token whose successor was used, however soon              | `SESSION_REVOKED`, `refresh-reuse`        |
| A pair a retry replaced                                     | `SESSION_REVOKED`, `refresh-reuse`        |

So a client still sends one refresh at a time and saves the new tokens before it uses them. Two refreshes with the same token at once both get tokens, the second as a retry, and only the second pair is current: a client that kept the first pair loses the session when it refreshes with it.

**What the 30 seconds cost.** A thief with a copy of a refresh token can use it within 30 seconds of the owner's first use, or before it, and get tokens of their own. That is noticed when the other holder refreshes next, at the latest: whoever used the token first holds a pair that the second use replaced, and whoever used it second holds the current pair, which works until the first one refreshes. Then the session ends, for both, with `refresh-reuse`. Until then both holders' tokens work, however long that is: if the other holder never refreshes again, the thief keeps the session. A copy used after the owner has refreshed again, or 30 seconds or more after the first use, ends the session at once.

A server whose clock is behind the one that saved the first use gives a retry that much longer, and never refuses one that came at once: it counts the 30 seconds from the saved time by its own clock.

Only a token the session really had counts as spent. A refresh token is `<session id>.<secret>`, and the server keeps the SHA-256 of each secret a session has spent (`spent_refresh_tokens`) until that token would have expired on its own: `REFRESH_TOKEN_TTL_DAYS` after it was issued. A made-up token, also one that names a real session, matches nothing and changes nothing. So does a spent token that old: it would be refused as expired anyway. Each refresh adds one such row.

Refreshes of one session take turns: each locks the session's row (`for update`) before it looks at the token, so one that waits sees what the one before it saved, and a refresh and a logout at once leave the session ended. The row keeps the hash of the token whose use issued the current one, and when it was first used, for a retry. A refresh locks nothing else, and never the account.

A server whose clock is a little behind another's doesn't move a session's last refresh back: the later of the two times counts.

## One device at a time

An account has at most `MAX_SESSIONS_PER_ACCOUNT` sessions at once (default 1). A new session, of a sign-in or of a new account, revokes the account's other sessions past the limit: with a limit of 1 all of them (`signed-in-elsewhere`), above it the oldest by when they started (`session-cap`), so that the new one and the newest others make up the limit. A session that has expired takes no place: it is revoked whenever another session starts, however new it is. Refreshing never revokes another session.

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
| `ban`                 | an operator [banned](#bans) the account.                                                 |
| `deletion`            | the account's player or an operator asked for it to be [deleted](#deleting-an-account).  |

After `signed-in-elsewhere` a client must not sign in again on its own: the other device would do the same, and the two would take the account from each other forever. It shows something like "Signed in on another device. Reconnect on this device", and signs in again only when the player taps it.

A session that has ended never works again, and keeps the reason it ended with first. Neither route takes an [`Idempotency-Key`](../getting-started.md#sending-a-request-twice): a second copy, sent because the answer to the first was lost, finds the session ended and gets `SESSION_REVOKED` with the reason of the first, which tells the client that the first one worked.

Every way a session ends goes through one method, `SessionService.revokeSessions`, in the transaction that ends it: it takes the account, the session ids or "all", and the reason. To end all of them it locks the account's row first, so a session that starts at the same time either ends too or starts after.

### Other features hear of it

`revokeSessions` publishes the [domain event](../conventions.md) `account.sessions-revoked { accountId, sessionIds, reason }` in the transaction that ends the sessions, so the event commits or rolls back with them. A refresh that ends its session (`refresh-reuse`) commits that and its event first, and only then answers 401.

- **Only sessions this call ended.** `sessionIds` lists each session the call ended, and no other. A session that had ended before is in no event of a later call: a logout sent again, or signing out everywhere again, publishes nothing. Two calls at once that end the same session publish it once, also on two servers: the second waits for the first's lock on the row and then finds the session ended. A call that ends nothing, such as a new session under the limit, publishes no event.
- **Always a list, never `"all"`.** Signing out everywhere lists every session it ended too. A session that starts after the commit is never in the list, so a consumer that closes what the list names closes every ended session's sockets, and never one of a session that started later, however late its message arrives. `"all"` is in the event's type from the decision that made it, but nothing sends it: a consumer that got it couldn't tell which sessions started after.
- **Ids only.** The account and session ids and the reason: never a token or a hash of one.
- **Once.** Listeners get it when the work has finished, before the commit, and their writes commit with it. A unit of work that runs again starts with no event, so each listener gets it once, from the try that commits. A consumer that acts outside the database, such as closing live sockets, asks for after-commit work, which runs once after the commit and never after a rollback, a time limit, a listener that throws, or a connection lost during the commit.

Its listeners run while the transaction holds the rows of the sessions it ended, and the account's row when it locked it. They lock no base or alliance: sessions come after both in the lock order.

The [live sockets](../live-updates.md#when-its-session-ends) of the sessions it lists close on every server, with the same `reason`.

## Bans

An operator can keep an account out of the game: a **ban** ends all its sessions at once, and until it ends the account can't sign in or refresh. Its bases stay as they are, on their maps, in their alliances, in every world: other players see nothing of the ban, and the bases can be attacked, scouted and helped as any base of a player who doesn't play. Nothing bans an account by itself.

### What the player sees

| When                                                           | Answer                                             |
| -------------------------------------------------------------- | -------------------------------------------------- |
| A request with an access token of the account, from the ban on | 401 `SESSION_REVOKED` with `reason: "ban"`         |
| A [sign-in](#signing-in) with one of its identities            | 403 `ACCOUNT_BANNED` `{ until, reasonCode }`       |
| A [refresh](#refreshing) with one of its sessions' tokens      | 403 `ACCOUNT_BANNED` `{ until, reasonCode }`       |
| The same once the ban has ended                                | The sign-in works; old sessions stay ended (`ban`) |

`until` is when the ban ends, as an ISO time, or null for a ban for good. `reasonCode` is a code such as `cheating`, which the client shows a text of its own for, in the player's language. That is all a player learns: never the operator's note or name. A client that gets `SESSION_REVOKED` with `ban` may sign in again once, to learn `until` and the reason, and then shows them and stops: it signs in again only when the player asks, after `until`.

Why an access token gets `SESSION_REVOKED` and not `ACCOUNT_BANNED`: each request reads only its session, by its id, and the ban has ended that session. Reading the account's bans on every request would cost a second read, and tell the player nothing that the next sign-in doesn't.

### Finding an account

Every admin route about an account takes its id. A player finds theirs in the client, which shows the `id` of [`GET /accounts/me`](#creating-an-account) on its support or settings screen, where the player can copy it into a support request. Ask for that id: a base's name can change, and the same name can be in several worlds.

`GET /admin/accounts/<account id>`, with the two headers below, shows the account:

| Field             | What                                                                                                                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `createdAt` | The account.                                                                                                                                                                                                                |
| `refundCount`     | How many of its purchases the stores refunded (see [refunds](receipts.md#refunds)), without test purchases of a sandbox.                                                                                                    |
| `deletion`        | Its [deletion](#deleting-an-account), `{ requestedAt, deletesAt, actor, deletedAt }`, or null when none was asked for. `actor` is the operator who asked, null for the player; `deletedAt` is null until it is carried out. |
| `ban`             | Its active ban, as below, or null.                                                                                                                                                                                          |
| `bases`           | Its bases, each `{ id, name, world: { id, number, name } }`.                                                                                                                                                                |
| `identities`      | How it signs in: `{ provider, linkedAt }`, oldest first.                                                                                                                                                                    |
| `sessions`        | Its newest 100 sessions, ended ones too: `{ id, deviceLabel, createdAt, lastRefreshedAt, revokedAt, revokeReason }`.                                                                                                        |
| `bans`            | Every ban it had, newest first, each `{ id, from, until, reasonCode, note, actor, liftedAt }`.                                                                                                                              |

**Serial refunders.** Used items aren't taken back after a refund, so a player could buy, use and refund again and again. Each refund counts on the account, until the store [reverses it](receipts.md#what-a-reversal-gives-back), and `GET /admin/accounts?minRefunds=<n>`, with the same headers, lists the accounts with at least `n` refunds (default 1, at least 1), most first: `{ accounts: [{ id, createdAt, refundCount }], next }`, 50 a page. Pass `next` as `?after=<next>` for the following page; it is null on the last. Accounts with equal counts come by id, so paging goes on across them. A count that grows while you page moves its account up: one you have read never comes again, and one you haven't may be missed until you read the list again. Look such an account up, and ban it when it keeps doing so.

Nothing in the lookup signs anybody in. An identity shows only its provider, not its subject: a guest's subject is a hash of the device's secret, and a Google or Apple subject names the person at that company, which an operator needs neither to help the player nor to ban them. Sessions show no token and no hash.

### Banning and lifting

Bans are [admin routes](../getting-started.md#api): they exist when the server has `ADMIN_TOKEN`, and take `Authorization: Bearer <ADMIN_TOKEN>` and `X-Admin-Actor: <your name>`. Send the header once; twice is refused. The name is kept with the ban as who gave it, and the [admin audit log](../getting-started.md#admin-audit-log) keeps who banned and who lifted.

```sh
curl -X POST https://game.example/admin/accounts/<account id>/ban \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "X-Admin-Actor: Alice" \
  -H "Content-Type: application/json" \
  -d '{ "until": "2026-02-01T00:00:00Z", "reasonCode": "cheating", "note": "ticket 4711: spoofed GPS" }'
```

- **`until`** is when it ends by itself; leave it out for a ban for good. It must be after now (400 `BAN_ENDS_IN_PAST`). Nothing has to run for a ban to end: from `until` on, the account signs in again.
- **`reasonCode`** is what the player is told: up to 64 lowercase letters and digits, joined by `-`, `_` or `.`. Agree on a short list with whoever writes the client's texts.
- **`note`** is for other operators: what happened, a ticket. The player never sees it.

The answer is the ban (201). Its sessions end in the same transaction, which publishes [`account.sessions-revoked`](#other-features-hear-of-it) with the reason `ban` once, for the features that act on ended sessions.

**A ban while one is active.** One that says the same, `until`, `reasonCode` and `note`, changes nothing and answers the active ban (200): so a call sent twice, because its answer was lost, bans once. One that says something else replaces the active ban: that one gets `liftedAt` at the moment the new one starts. So to make a ban longer, shorter or permanent, ban again.

**Lifting.** `DELETE /admin/accounts/<account id>/ban` with the same two headers lifts the active ban (204): the account can sign in again at once. Its sessions stay ended, so the player signs in again. Without an active ban it changes nothing, so sending it twice is safe, and a ban that ran out keeps the time it ended.

**At the same time.** A ban locks the account's row, then ends its sessions, and a sign-in locks the same row before it starts a session, also on two servers. So a sign-in either comes first, and the ban ends its new session with the others, or waits and is refused. A refresh that renewed its session just before the ban commits gets tokens that the ban has ended by the time they reach the client. After the commit nobody gets a token that works. A ban starts at its commit on every server, also on one whose clock is behind; only when it ends goes by each server's clock.

### What is kept

Every ban is a row of `account_bans` for good: `from`, `until`, `reasonCode`, `note`, `actor` (the operator's name) and `liftedAt`. Who lifted or replaced it is in the [admin audit log](../getting-started.md#admin-audit-log). The account is banned while a row is active: not lifted, and `until` null or still ahead.

## Deleting an account

A player can delete their account from the game, as the App Store (guideline 5.1.1(v)) and Google Play ask. The deletion waits `ACCOUNT_DELETION_GRACE_DAYS` (default 14), so a player who changes their mind, or whose child pressed the button, can take it back. Then [maintenance](#when-it-is-carried-out) carries it out.

### Asking for it

`POST /accounts/me/deletion` asks for the caller's account to be deleted. It answers `{ deletesAt }` (201): nothing is deleted before that time. In the same transaction it ends every session of the account, the caller's own too, with the reason `deletion`, and publishes [`account.sessions-revoked`](#other-features-hear-of-it) once: from the commit on, every device of the account gets 401 `SESSION_REVOKED` with `deletion`, and its live connections close.

Asked for again while a deletion waits, it keeps the first date, ends no session and answers `{ deletesAt }` with that date (200). So the date can't be pushed back by asking again, and a click sent twice deletes on the first date. Like logging out, the route takes no [`Idempotency-Key`](../getting-started.md#sending-a-request-twice): a copy sent because the answer was lost finds its session ended and gets `SESSION_REVOKED` with `deletion`, which tells the client that the first one worked.

An operator asks for it with `POST /admin/accounts/<account id>/deletion`, with the [admin headers](#banning-and-lifting), `X-Admin-Actor` once, when a player asks through support or the game's web form (the form is the game's, not the engine's): it works as the player's own request, and keeps the operator's name with the deletion. The lookup shows the deletion and who asked for it. Only the account's own player, with one of its sessions, and an operator can ask: no route takes another player's account.

`ACCOUNT_DELETION_GRACE_DAYS` is a whole number of days from 0 to 365; anything else stops the boot. A deletion keeps the date it was given: a new value applies to the deletions asked for from then on. With 0 there is no wait, and the next maintenance pass deletes the account; until then the player can still sign in and take it back. Keep it above 0 on a live game.

### Waiting

While a deletion waits, the account is as it was: its bases play on, and a player who [signs in](#signing-in) gets their tokens (200) with

```json
{
    "pendingDeletion": {
        "code": "ACCOUNT_PENDING_DELETION",
        "deletesAt": "2026-02-01T12:00:00.000Z"
    }
}
```

beside `accountId`, `accessToken` and `refreshToken`. It isn't an error: the client shows the date and offers to keep the account. `GET /accounts/me` shows `deletesAt` too, null when nothing waits. A refresh tells nothing new: a session that refreshes was started after the deletion was asked for, by a sign-in that showed the date.

### Taking it back

`DELETE /accounts/me/deletion` takes the waiting deletion back (204): the account stays, and the sessions it ended stay ended. Without a waiting deletion it changes nothing and answers 204 too, so sending it twice is safe. It takes no `Idempotency-Key` either. Once the deletion has been carried out, the request gets 401 `SESSION_REVOKED` with `deletion`, as every other request of the account does. A deletion can be taken back until it is carried out, also after `deletesAt` while maintenance hasn't come to it yet.

### When it is carried out

Each [maintenance pass](pruning.md#account-deletions) carries out the deletions that are due: those whose `deletesAt` has passed by more than servers' clocks may differ (5 seconds), so that a server whose clock runs ahead never deletes before the date. Without maintenance, nothing is deleted: run it with `PRUNE_INTERVAL_MINUTES` or `POST /maintenance/prune`. A deletion is carried out the first pass after its date, at the latest a pass interval later. Unless an [arrival](../arrivals.md#catch-up) of one of its bases holds it: a deletion settles and saves the bases, so it first processes their arrivals that are due, and one that can't be processed yet makes it wait for the next pass, with the base in `pendingBases` of the pass's result. That is a few seconds for most, about 30 seconds for an arrival that fails until it is ended safely, and as long as it takes for one whose kind is paused or unknown to every server, or that keeps running past a time limit. Until then the account stays as it is, with its sessions ended since the deletion was asked for. An operator who sees a base in `pendingBases` for long finds its arrival, and [what to do](../arrivals.md#what-an-operator-does) there: with `GET /admin/arrivals?failed=true` if it is failing, and with `GET /admin/arrivals` if its kind is unknown to every server, since such an arrival was never tried and is only in the full list. Cancelling a failing one lets the next pass delete the account; one of an unknown kind needs a version that knows its kind again before it can be applied or cancelled.

It takes one account at a time, each in a transaction of its own, so a failure, or a server that stops half-way, leaves all of that account for the next pass, and the other accounts go on. Two servers' passes at once delete an account once. In that transaction:

- **Every base of the account, in every world, leaves its alliance** by the rules of a player's [leave](alliances.md): a leader's alliance passes to the highest-ranked member left, the last member's alliance disbands, its reinforcements at allies and the allies' reinforcements at it go home, and rallies use membership at launch, as after any leave. A leave refuses nothing a deletion could meet, so the deletion never waits for a rally or a march. A base's request to join an alliance goes too, and so do the invites it has.
- **Each base gets its fallback name** (`Base-<start of its id>`), by the rules of an operator's reset of a profile: no motto, the reset's report in its own inbox. The names and avatars it had before are forgotten, so no report filed later shows them, and the messages it posted in chat show the fallback name as their author. The bases it had [direct threads](chat.md#direct-threads) with still read them, and can't post there any more (`CANNOT_MESSAGE`).
- **Each base's [commanders](commanders.md) go.**
- **Each base's [notification settings](notifications.md#settings-of-a-base) go**, and the [pushes](notifications.md#the-outbox) about it, sent or not.
- **A direct thread whose other account is deleted already goes**, with all of its messages: nobody can read it any more. The others [stay](#direct-messages-stay).
- **What its bases have [read](chat.md#unread) in chat goes**, in every channel.
- **The account's sessions end** with `deletion`, through the one way sessions end, so that devices and live connections hear of it; then they are deleted, with their spent refresh tokens and the [push devices](notifications.md#devices) they registered. So are its identities and the [keys of its actions](../getting-started.md#sending-a-request-twice), with what they saved.
- **The account's row stays**, with `deletedAt`, for its receipts and its bases.

The bases stay on their maps, inert: nobody plays them any more, and other players can attack, scout and help them as any base of a player who stopped playing. Removing them from the map may come later.

**After it,** nothing signs in to the account again: an access token gets 401 `UNAUTHORIZED` (its session is gone), a refresh token `INVALID_REFRESH_TOKEN`, and a sign-in with one of its identities starts a **new, empty account**, since the identity is free again. A client that signs in with its guest secret after the date gets that new account (201): it should tell the player their old account was deleted. A request that was on its way when the pass ran, and waited for its locks, is refused with `SESSION_REVOKED` (`deletion`) and changes nothing: a sign-in that waited for the pass finds the identity gone and starts a new account, a link or an unlink is refused, and so is any action on a base, such as a rename, and a [receipt](receipts.md#submitting-a-receipt), which grants nothing and leaves the payment to the store's refund.

**At the same time.** The pass takes the alliances of the account's bases, by id, then its bases, then the account's row (a stronger lock than a session's, which also waits for a base being founded or a [direct message](chat.md#locks) being sent to one of its bases), then its sessions, then its bases' direct threads, then what its bases have read in chat. A cancel, a sign-in and a link take the account's row too. So a cancel that comes first wins, and the pass deletes nothing; a cancel that comes while the pass holds the account waits, and finds the account deleted.

### What is deleted and what is kept

This is what an operator can tell a player, and what the game's privacy page can say. "Kept" means kept in the game's database, not shown to other players unless the table says so.

| What                                                         | After the deletion                                                                                                                  |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Identities: the Google, Apple or guest subject               | Deleted. The same Google or Apple account can start a new game account.                                                             |
| Sessions, refresh tokens, device labels                      | Deleted.                                                                                                                            |
| The keys of the account's actions and their saved answers    | Deleted.                                                                                                                            |
| Push devices, and which pushes each base gets                | Deleted (see [notifications](notifications.md)).                                                                                    |
| Base names, mottos, earlier names                            | Replaced by the fallback name; the motto and every earlier name and avatar are gone.                                                |
| Chat messages the bases posted                               | Kept, under the fallback name, until newer ones push them out (`keep`). In [threads](#direct-messages-stay) until both accounts go. |
| How far the bases have read in chat                          | Deleted.                                                                                                                            |
| Alliance announcements the bases posted                      | Kept, with their text, while the alliance keeps them; they name the base by id, so they show its fallback name.                     |
| Alliance invites the bases sent                              | Kept, while they wait: an invite is the alliance's. They name the base by id.                                                       |
| Reports in other players' inboxes                            | Kept as they were filed, with the names of that moment, until the inbox's newest 50 push them out.                                  |
| Event rankings and alliance history                          | Kept; they name the bases by id, which now show the fallback name.                                                                  |
| The bases, their buildings, armies and map tiles             | Kept, inert, on their maps.                                                                                                         |
| The commanders the bases own                                 | Deleted.                                                                                                                            |
| Receipts of purchases                                        | Kept, with the account's id, for the stores' refunds and the accounts of the game.                                                  |
| The account's row: id, creation time, refunds, its deletion  | Kept, with `deletedAt`.                                                                                                             |
| Bans, with the operator's note and name                      | Kept, as the account's history. A note may name the player: write notes without personal data.                                      |
| The [admin audit log](../getting-started.md#admin-audit-log) | Kept, with the ids of the account and its bases, the operators' names, and bans' times and reason codes, not notes.                 |
| Analytics events                                             | Kept with the account's id until [#223](https://github.com/Kertsu/4x-engine/issues/223) gives them new random ids in the same pass. |
| The game's own logs and backups, and copies outside the game | Not the engine's: the operator deletes them by their own rules.                                                                     |

### Direct messages stay

Nobody can post in a [direct thread](chat.md#direct-threads) with a deleted account, so no newer message pushes its texts out. The other player still reads them, as long as their own account exists. When it is deleted too, that deletion deletes the thread, with both players' texts, in its own transaction. When both accounts are deleted at the same moment, also on two servers, the one that commits second does.

### Banned accounts

A ban doesn't stop a deletion, and a deletion doesn't lift a ban. A banned player can't sign in, so they can't ask for a deletion or take one back themselves; an operator can ask for it for them. A ban that starts while a deletion waits ends the sessions as any ban does, and the deletion is carried out on its date. A sign-in of a banned account that waits for deletion gets `ACCOUNT_BANNED`, not the date.

A deletion frees the account's identities, so the same Google or Apple account can start a new account afterwards, and that account isn't banned: decision 11 of #178 wants a deleted player able to start fresh. An operator who sees a banned player come back that way bans the new account. So a player who is banned can get a fresh start by asking support for a deletion and waiting its days, and losing everything their account had.

### Apple's tokens: open before a release on iOS

Apple asks an app that deletes an account to also revoke the player's Sign in with Apple tokens (guideline 5.1.1(v), "Revoke tokens", TN3194). The engine doesn't do that yet, and needs the owner's Apple developer settings for it: a Team ID, a Key ID and the `.p8` key, which sign the `client_secret` of `POST https://appleid.apple.com/auth/revoke`. The engine keeps no Apple token to revoke: a sign-in takes only the identity token. The way recommended: the client runs Sign in with Apple again when the player asks for the deletion, and sends the new authorization code with it; the server exchanges the code (`POST https://appleid.apple.com/auth/token`) and revokes the token at once, outside the deletion's transaction, keeping nothing. Until that is built, a release on iOS isn't complete. Check Apple's pages before building it.

## Tokens

An access token is `<payload>.<signature>`, both base64url without padding. The payload is the JSON of `{ accountId, sessionId, exp }`, `exp` in whole seconds since 1970. The signature is an HMAC-SHA256 with `AUTH_SECRET` of `access-token-v1.` followed by the payload as sent. The name of the kind is signed with it, so a later kind of token signed with the same secret can never pass for an access token. A client needn't read the payload. The token works while the server's clock is before `exp`, and not at `exp` itself.

A refresh token is `<session id>.<secret>`, the secret being 32 random bytes in base64url. The database keeps only the SHA-256 of the secret, so a copy of the database holds no token that works.

## What is kept

An identity is one row: its provider, its subject, its account and when it was linked. No email, and nothing a client could sign in with.

A session is one row, and each refresh, retries too, adds a row with the hash of the token it spent and when that token was issued. [Maintenance](pruning.md#sessions) deletes a session, and its spent tokens, once it was last refreshed more than `REFRESH_TOKEN_TTL_DAYS` and its margin ago, and a spent token once it was issued that long ago. So there are at most as many sessions as were started or refreshed in the last 60 days and a margin, and at most as many spent tokens as there were refreshes then: a client that refreshes when its access token runs out adds about 4 an hour of play.

## Changing the settings

- A new `AUTH_SECRET` ends every access token at once (401 `UNAUTHORIZED`), but no session: the refresh tokens don't depend on it, so a client refreshes and goes on. All servers need the same secret: one with another refuses the tokens the others sign, so give it to all of them at once. [Live tickets](../live-updates.md#connecting) go on working.
- A shorter `ACCESS_TOKEN_TTL_SECONDS` applies to the access tokens issued from then on.
- A lower `MAX_SESSIONS_PER_ACCOUNT` leaves the sessions of each account as they are until the account starts a new one, which revokes all past the new limit.
- `REFRESH_TOKEN_TTL_DAYS` counts from each session's last refresh whenever it is read, so a lower one expires at once every session that wasn't refreshed for that long, and a higher one gives every session more time.

## Cost

Checking a request's session is one read of the session by its id, in a short transaction of its own (3 round trips: begin with the time limits, the read, commit), on a connection that it gives back before the request's own work takes one, so a request never holds two. That read doesn't wait for the work lock, so maintenance that runs alone doesn't hold it up. When no connection comes free within `DATABASE_CONNECTION_TIMEOUT_SECONDS`, the request returns [503 `SERVER_BUSY`](../getting-started.md#busy-server). A request reads its session once, however often its route asks who sent it. A server that is stopping finishes the requests in progress, their session checks with them, before it closes its connections.
