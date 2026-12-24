# Notifications

The engine can push a short message to a player's phone when something happens to one of their bases, such as an attack on its way. It never talks to phones itself: it records what to push, and an adapter sends it. A push is never game state: one that is lost changes nothing in the game.

## notifications.json

Optional `notifications.json` says what a game pushes. Without it, or for a trigger it doesn't list, the engine pushes nothing.

```json
{
    "triggers": {
        "attack.incoming": { "playerCanDisable": false },
        "job.done": {},
        "transfer.received": { "collapseSeconds": 300 }
    }
}
```

| Trigger             | Pushed when                                                           |
| ------------------- | --------------------------------------------------------------------- |
| `attack.incoming`   | a march sets out to [attack](#attacks) the base.                      |
| `scout.incoming`    | a [scout](#scouts) reaches the base, not before.                      |
| `rally.incoming`    | a [rally](#rallies) launches toward the base.                         |
| `job.done`          | a build, training, healing or research [job](#jobs) of the base ends. |
| `march.returned`    | a march is home again.                                                |
| `transfer.received` | [resources](#transfers) sent to the base arrive.                      |
| `alliance.invite`   | an [alliance](#alliances) invites the base.                           |
| `alliance.request`  | a base asks to [join](#alliances) the base's alliance.                |
| `alliance.joined`   | an alliance approves the base's request to [join](#alliances).        |

Each trigger takes these settings, both optional:

| Setting            | Meaning                                                                                                                                                                | Default |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `collapseSeconds`  | After a push, the next of the same [key](#keys-and-collapsing) within this many seconds waits for the window's end, and goes then with the newest data. At most 86400. | 0       |
| `playerCanDisable` | Whether a player may [turn it off](#settings-of-a-base) for a base.                                                                                                    | true    |

A trigger the engine doesn't know, or any other key, stops the boot. `notifications.json` counts towards the pack's [version](versioning.md): change it, and the pack needs a new `version`.

So far the engine pushes all of them but `march.returned`, which comes later (#132): until then, a pack may enable it and players may turn it off, but nothing asks for such a push.

### Attacks

`attack.incoming` goes to the owner of the base that is the target, never to the sender, at once when the march sets out. Its `data` is `{ attackerBaseId, arrivesAt }`, and its key `march:<march id>:incoming`.

- The attack is in the target's base view as `incoming` from the moment it is sent. The army is in neither.
- A recall takes back a push that isn't sent yet. Mostly it went out within seconds of the attack: then the recall only takes the attack out of the base view, and nothing more is pushed.
- Nothing else stops an attack on its way. One whose sender's account is [deleted](accounts.md#when-it-is-carried-out) or banned still arrives, and so does one that finds an ally or a shield, so their pushes stay. So does the push of one whose landing [ends safely](../arrivals.md#failures): the target saw it coming until then.
- "At once" is by the clock of the server that sends the march, also when the march itself [starts later](time.md#servers-whose-clocks-differ), after what another server saved. `arrivesAt` is always the one the game shows.
- The marches of a rally ask for none: a rally has a [trigger of its own](#rallies).

### Scouts

`scout.incoming` goes to the owner of the base that is scouted, never to the sender, once the scout has [landed](scouting.md#landing-and-intel): it is asked for in the transaction that saves the target's `base.scouted` report, and due at once. Its `data` is `{ senderBaseId, arrivesAt }`, and its key `scout:<scout id>:incoming`.

- A scout on its way is never shown to its target, so nothing asks for a push before, and none tells when the scout set out.
- It goes out whenever the report does, also when an alliance or a shield keeps the scout from seeing anything. A scout that is recalled, or whose landing [ends safely](../arrivals.md#failures), has neither.
- One that lands late, as after an outage, is pushed late too. `arrivesAt` is when the scout was there.

### Rallies

`rally.incoming` goes to the owner of the base that a [rally](rallies.md) is for, when the rally launches. Its `data` is `{ leaderBaseId, arrivesAt }`, and its key `rally:<rally id>:incoming`. A rally on a spawn pushes nothing.

- The target has the rally in its base view as `incoming` [from its start on](attacking-bases.md#base-rallies), with its leader and when it launches and arrives. So the push is written at the start, due at `launchAt`, and its `createdAt` says no more than the view does. It doesn't say who joined, or how many.
- Nothing moves `launchAt` or `arrivesAt`, and the [launch](rallies.md#the-launch) leaves the push alone. A join, and a member who turns back or leaves, change nothing about the push.
- **The leader calls it off** before the launch, or back after it: that takes back a push that isn't sent yet. Mostly it goes out within seconds of the launch, and then nothing more is pushed. A rally whose [launch fails](rallies.md#when-a-launch-fails) for good never sets out, and one whose [landing fails](rallies.md#when-a-landing-fails) never arrives: that takes back the push in the same way, if it is still waiting by then.
- **The leader isn't in the alliance at the launch**, so the rally [doesn't go](rallies.md#gathering-and-launch): a leave, a kick, a disband or the deletion of its account before `launchAt` takes the push back. The target's view still lists the rally as gathering until then. A leader who is back in the same alliance before `launchAt` leads the rally after all, so the push is asked for again. Its `createdAt` is then the moment of the return, which the alliance's list of members shows as well.
- Once it has launched, only the leader's recall or a failed landing stops it. It still arrives when the leader leaves the alliance or its account is deleted, and when it finds an ally or a shield, so its push stays.
- A server whose clock is ahead sends the push that much early. A rally called off, or whose leader leaves, in just those seconds has been pushed already. If that leader is back by the launch, the rally is pushed twice.

### Jobs

`job.done` is due the moment the job ends, and its `data` says what is there then:

| `kind`     | Besides `kind`                | Meaning                                            |
| ---------- | ----------------------------- | -------------------------------------------------- |
| `build`    | `buildingId`, `slot`, `level` | The [slot](building-slots.md) has reached `level`. |
| `training` | `unitId`, `count`             | So many new units are home.                        |
| `heal`     | `unitId`, `count`             | So many wounded units are back.                    |
| `research` | `researchId`, `level`         | The research has reached `level`.                  |

`slot` is 0 for a building without slots. For example, `{ "kind": "build", "buildingId": "tower", "slot": 1, "level": 3 }`.

The push is written when the job starts, with the key `job:<job id>`. A speed-up [item](items.md) or an ally's [build help](alliances.md#build-help) moves it to the job's new end, for the player whose job it is; one that ends the job, like a job that takes no time, makes it due at once. Nothing else moves the end of a job or takes it away, so nobody has to write anything when it comes:

- Reading the base, or an attack on it, changes neither the job nor its push. It is sent at the job's end, whether the base was saved before, after or not at all.
- No other job can raise the same building slot or research meanwhile, so `level` is the one it reaches.
- A new pack leaves a running job as it is: [ids and levels never go](versioning.md#what-a-patch-may-not-change), an entry it [retires](versioning.md#retiring-an-entry) still finishes, and other times count for the next job only. A pack in development that drops an id all the same (`PACK_ALLOW_ID_REMOVAL`) still gets the push, with the id it dropped.
- A player who turns `job.done` off and on again still gets the push of a job that nothing moved meanwhile. One that started or moved while it was off has none, unless something moves it again.
- When the account is [deleted](accounts.md#when-it-is-carried-out), its pushes go. The job still ends on the base that stays behind, and nobody is told.

As each job has a key of its own, `collapseSeconds` never makes one push of two jobs.

### Transfers

`transfer.received` goes to the owner of the base that a [transfer](transfers.md) was sent to, never to the sender, once it has [landed](transfers.md#landing): it is asked for in the transaction that adds the goods and saves the receiver's `transfer.received` report, and due at once. Its `data` is `{ transferId, fromBaseId, delivered, arrivesAt }`, for example `{ "transferId": "…", "fromBaseId": "…", "delivered": { "wood": 90 }, "arrivesAt": "2026-01-01T00:10:00.000Z" }`, and its key `base:<receiving base's id>:transfer`.

- It says what the report does. `delivered` is what arrived after tax, by resource, also when a debt or a full storage left the base with less; neither tells.
- **One key per receiving base**, whoever sends. Transfers that land before the push is sent, or within `collapseSeconds` of the last one, make one push that tells of the newest only, not of a sum; the reports have them all. Without `collapseSeconds`, transfers that land seconds apart are mostly pushed one by one.
- The newest is the one that lands last in the game: a base's landings are processed in their [order](../arrivals.md#order), at one instant by id, however late that is. Of two pushes that arrive out of order, a client keeps the one with the later `arrivesAt`, and of the same `arrivesAt` the one with the greater `transferId`, compared as text, which is that order. It doesn't go by `createdAt`: two servers whose clocks are apart may date the newer one's earlier.
- Nothing is pushed when a transfer sets out, nor when it [goes back](transfers.md#going-back) to its sender. One that goes back takes no push back either: the one that waits tells of another that did land.
- One that lands late, as after an outage, is pushed late too. `arrivesAt` is when it was there.

### Alliances

| Trigger            | Goes to                        | Due     | `data`                                | Key                                                           |
| ------------------ | ------------------------------ | ------- | ------------------------------------- | ------------------------------------------------------------- |
| `alliance.invite`  | the base that is invited       | at once | `{ allianceId, byBaseId, expiresAt }` | `alliance:<alliance id>:invite:<base id>`                     |
| `alliance.request` | each member who may approve it | at once | `{ allianceId, requesterBaseId }`     | `alliance:<alliance id>:request:<member's base id>:<base id>` |
| `alliance.joined`  | the base that was let in       | at once | `{ allianceId }`                      | `alliance:<alliance id>:joined:<base id>`                     |

**An invite.** The push says what the base's list of [invites](alliances.md#invites) does: `byBaseId` is the member who sent it.

- A new invite in place of one that waits asks for a push again, as it may name another rank and has another end. With `collapseSeconds`, inviting a base again and again, also after a revoke, makes one push per window.
- Whatever ends the invite takes back a push that isn't sent yet: the base declines it, joins or founds an alliance, or its account is deleted; the alliance revokes it or disbands. It stays when only its sender leaves, as the invite does.
- Nobody writes anything when an invite expires, so the push says until when it counts, and is [skipped](#sending) from then on. So one that waited for its window's end, or for a server to run again, never tells of an invite that is gone.

**A request.** The push says what the alliance's list of requests does. It goes to the members who may [approve it](alliances.md#ranks-and-titles) when the base asks: the leader, and those whose rank has `approveRequests`, each with a key of their own.

- Whatever ends the request takes back the pushes that aren't sent yet: the base cancels it, asks another alliance, joins or founds one, or its account is deleted; a member approves or rejects it; the alliance closes or disbands.
- A member who may no longer approve, by a new rank, by handing over the lead or by leaving in any way, loses theirs. One who comes to have a say while a request waits gets no push of it; the list shows it.
- Asking the same alliance again while the request waits pushes nothing: it tells the members nothing new. A request that was cancelled and sent again is a new one, so set `collapseSeconds` if a base shouldn't be able to push the same members again and again that way.
- A new pack that takes `approveRequests` from a rank takes no push back. It was due at once, so mostly it is sent already.

**A join.** Only a base that somebody else let in gets the push, when a member [approves its request](alliances.md#joining). One that joins an open alliance, accepts an invite or founds an alliance did so itself. The push doesn't say who approved, as the game doesn't tell the base. If the base leaves, is kicked or the alliance disbands before the push is sent, it is taken back.

## Settings of a base

A player chooses per base what it gets pushed, since an account can have a base in several [worlds](worlds.md).

`GET /bases/:id/notification-settings` answers `{ triggers }`: every trigger the pack enables, in the order of the table above, each as `{ trigger, enabled, playerCanDisable }`.

`PUT /bases/:id/notification-settings` with `{ disabled: [...] }` turns off the triggers listed and every other one on, and answers as `GET` does. A trigger the pack doesn't enable, or doesn't let players turn off, gets 400 `NOTIFICATION_NOT_DISABLABLE`, and a name the engine doesn't know 400 `BAD_REQUEST`; nothing changes then. A base without settings gets everything the pack enables. Settings are kept when the pack changes: a trigger a player turned off comes back while the pack doesn't let players turn it off, and is off again when it does.

## Devices

`PUT /accounts/me/devices/:deviceId` with `{ platform, token }` registers the device the request comes from, and answers `{ deviceId, platform, registeredAt }`:

- `deviceId` is the client's own name for the device, chosen once per install: 1 to 64 letters, digits, `.`, `_` and `-`. It is unique within the account; another account may use the same.
- `platform` is `android`, `ios` or `web`.
- `token` is what the push service knows the app on the device by: 1 to 4096 printable ASCII characters, without spaces.

**A token is a secret.** Whoever has it can push to that phone. The server sends it to the adapter, and nowhere else: no answer, no error and no log line holds it, also not when the query that saves it fails, and the database keeps its SHA-256 for the unique key. A request with a token that doesn't fit is refused with 400 `BAD_REQUEST`, and the message doesn't repeat it.

Rules:

- **A device belongs to a session.** It gets the account's pushes while the session that registered it lasts. When the session [ends](accounts.md#ending-sessions) (logout, signed out everywhere, signed in elsewhere, a spent refresh token, a [ban](accounts.md#bans), a [deletion](accounts.md#deleting-an-account) that was asked for) or expires, the device gets nothing more, and it goes with its session when [maintenance](pruning.md#sessions) deletes that. A registration whose session ends while it waits, whatever ends it, is refused with `SESSION_REVOKED` and takes no token. So a client registers its device again after every sign-in: the device then belongs to the new session.
- **A token belongs to one device.** Registering a token that another device had, of this account or another, takes it from that device. So when a phone signs in to another account, the old account's pushes stop reaching it.
- Registering a device again replaces its platform and token.
- **An account has at most 10 devices** (`MAX_DEVICES_PER_ACCOUNT`). Registering another forgets the one registered longest ago, which most likely is a phone the player no longer has. Registering a device again counts as new.
- `DELETE /accounts/me/devices/:deviceId` forgets the device (204). It answers the same for a device the account doesn't have.

Both routes change something for a player, so each takes an [`Idempotency-Key`](../getting-started.md#sending-a-request-twice), as do `PUT` settings: a repeat gets the first answer and changes nothing, also when another request changed the settings or device in between. Each counts towards the account's [budget](rate-limits.md) of writes, and `GET` settings towards its reads. A device's registrations take turns: each locks the account's row, as a new [session](accounts.md#one-device-at-a-time) does. When an account's [deletion is carried out](accounts.md#when-it-is-carried-out), its devices, the settings of its bases and the pushes about them go with it.

## The outbox

A push is written where the change that causes it is saved, in the same transaction: the action publishes a [domain event](../architecture.md#domain-events), and the notifications listener turns it into a row of `notification_intents`. So a push exists exactly when its change was saved, and an action that fails leaves none. Action code never knows about pushes.

Each row says whose push it is (the account that owns the base when it is written), which base and world it is about (the base's home world, as a device can have a base in several), its trigger, its data and when it is due: now for an attack, a scout or a transfer, the launch for a rally, the time something ends for a job. What a push holds is only what its player can already see in the game, such as the attacker's base and when it arrives; never army sizes.

**Without an adapter, nothing is written.** A server that can't send pushes would only pile them up, so with no adapter configured the listener writes nothing, and there is no loop and no `POST /maintenance/notifications`. Give every server the same adapter: a server without one writes no push for the actions it carries out. The one there is sends through [FCM](#fcm).

### Keys and collapsing

Every push has a **source key** that names what it is about, such as `march:<id>:incoming`. A key has one row, the newest push asked for it:

- Asking for a push of a key replaces the one of that key that isn't sent yet: a job sped up moves its push to the new end, and a second transfer to a base can replace the first one's push.
- Taking back a key (a recall, a cancel) drops its push if it isn't sent. The key still remembers its last push, so asking for it again within `collapseSeconds` of that push waits as before.
- A push that the base's player turned off takes back the push of its key, as it stands for the newest state.
- **Collapsing keeps the newest.** After a push of a key was sent, the next one of that key that is due within `collapseSeconds` waits until the window ends, and goes then with the newest data its key has: however often the key changes meanwhile, that makes one push. A key taken back meanwhile sends nothing. So the trigger chooses what collapses by its key: a key per march warns once per march, with its latest arrival time, a key per base once per base and window. A push a dispatcher is sending when its key changes, or is taken back, counts as sent at that moment, since it goes out all the same: the new version waits for the window too. Unless that send [fails](#sending): then no phone got anything, and the new version doesn't wait for the window.

**A deleted account** gets no push: carrying out its [deletion](accounts.md#when-it-is-carried-out) deletes the pushes about its bases, in the same pass as it writes what its own events ask of pushes, and one asked for later, as when someone attacks a base it left behind, isn't written. One that an action writes at that same moment finds no device when it is due, and is skipped.

What one action asks of pushes is written at once, after all its events, in ascending order of the keys' UTF-8 bytes (Postgres' `"C"` collation). Two actions that change the same key take turns on its row, and two that change several in any order never deadlock. Keys that follow each other in that order and are all asked for, or all taken back, take a few queries together, however many they are.

### Sources

Each of the engine's triggers has **sources**: for one domain event, a source says which pushes of its trigger to ask for or take back (`NotificationSources` in `notification-listeners.ts`, by trigger and then by event). A source reads what it needs and writes nothing. Several triggers may have a source for the same event. A source never asks early for something its player can't see yet: a push holds [when it was asked for](#sending) (`createdAt`), which would tell them, so it waits for the event that shows it.

**A trigger that is off costs an action no query.** A server listens only for the sources of the triggers its pack enables, and for none without an adapter, so the others are never asked and nothing is read or written for them. A new trigger has to do nothing for that. A push written before a pack turned its trigger off therefore stays as it was written, and is [skipped](#sending) when it is due. If a later pack turns the trigger on again before that, the push goes out as it was written, also when what it is about has moved or ended meanwhile; and what began while the trigger was off has no push until something changes it.

**A push never fails a player's action.** A source that throws is logged (without the values of any query) and asks for no push; the action and what its other events and other sources ask for go on. One exception: when one of the source's queries failed, Postgres has given up on the transaction, and nothing may go on in it. Then the action fails with that query's error, as with any failed query: `SERVER_BUSY` on a time limit, so the client sends it again. The same goes for a source that loads a base with an overdue [arrival](../arrivals.md#catch-up): that arrival is processed, and the action runs again from the start, its sources too. While it can't be processed, the action fails with `ARRIVAL_PENDING`. A source therefore never catches the error of a read, and keeps its reads few and simple: they run inside the player's action.

## Sending

A dispatcher sends what is due through the adapter, as a data-only message that the client puts into words: `{ id, type, baseId, worldId, data, createdAt }`, `type` being the trigger, `id` the same for every try of one push, so a client can drop a second copy, and `createdAt` when this version of its key was asked for, so that of two pushes of one key that arrive out of order, the client keeps the later. It goes to every device of the push's account whose session lasts, and a push for an account without one is skipped.

Each pass claims up to 50 due pushes in one short transaction, sends them side by side with no transaction or connection open, and saves their outcomes in another, until nothing is due (at most 20 claims a pass). A claim and a save each take the same few queries for 50 pushes as for one, so that they hold up the arrivals that share their [connection](#the-loop-and-the-route) for a few round trips to the database only. Claims pass over rows that another dispatcher or an action holds (`FOR UPDATE SKIP LOCKED`), so two dispatchers, on one server or several, never claim the same push. A claim holds its pushes for a **lease** of 2 minutes: a push that is still claimed then is due again, and the next claim takes it. Each claim counts as an attempt, but for a push that its key's [window](#keys-and-collapsing) still holds back: the claim itself postpones that one to the window's end, before it looks at the settings and devices, so it is never taken for one being sent.

- **A send that fails** is tried again after 30 seconds, then 60, 120 and so on, at most an hour apart. After 5 attempts it is dropped (`failed`). A lost push changes nothing in the game.
- **A send that takes 10 seconds counts as failed**, whatever the adapter does: the dispatcher stops waiting, and aborts the adapter's signal. What that send does later, succeed or fail, changes nothing.
- **A token the push service says is dead** is forgotten with its device, in a short transaction of its own after the outcomes are saved: when that fails, no push is sent again. It passes over a device that another transaction holds, or that was registered again since the send chose it. A later send reports a token that is still dead again.
- **A key that changes while its push is being sent** wins: the push in flight goes out all the same, since a send can't be taken back, but its outcome changes nothing about the new version, with one exception. When the send fails, the push no longer counts as sent, so the new version goes after the retry delay of that send (30 seconds after a first try), or at its own time when that is later, and not at the window's end. A key taken back meanwhile is never sent again; a key moved is sent again at its new time.
- **Settings are read again when a push is sent**, so a trigger the player turned off after it was written isn't sent.
- **A push that has expired** isn't sent (`skipped`): one whose `data` has an `expiresAt` that has passed, as an [invite](#alliances)'s has.
- **A trigger the server's pack doesn't enable** isn't sent either. While that pack is the active one, as after a deploy that turned the trigger off, each pass ends the ones that are due (`skipped`, up to 1,000 a pass). Otherwise a [newer pack](versioning.md#deploying-a-new-pack) is active and may enable the trigger, so the server leaves the push for one that knows it.

A server that another pack has made [outdated](../getting-started.md#outdated-server) notices only within `PACK_ACTIVE_CHECK_SECONDS`. It drops no such push in between: each pass looks for such pushes and asks which pack is active in one query, and doesn't rely on the last check. It does go on until then with the triggers its own pack enables, by that pack's `collapseSeconds`, so a trigger the new pack turns off may still be sent for that long, and one that the player turned off, but only the new pack no longer lets them, is still skipped. An action it still carries out goes by its own pack too: it neither writes nor changes a push of a trigger that only the new pack enables. So when a server of the new pack has written one, and such an action moves or ends what it is about, the push still goes out as it was written.

Pushes are sent at least once, and a few cases can send one twice:

| What happens                                                                                                         | Result                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The server dies after its claim, before it sends                                                                     | Sent once, by the next claim after the lease. The claim counted as an attempt.                                                                                                                                                                                                                   |
| The server dies after it sends, before it saves the outcome                                                          | **Sent twice**: the next claim after the lease sends it again.                                                                                                                                                                                                                                   |
| A send fails after it reached a phone: it took longer than 10 seconds, or reached only some of the account's devices | **Sent twice** to the devices it reached: the whole push counts as failed, and is tried again.                                                                                                                                                                                                   |
| A speed-up or a help is saved in the moment its job ends by itself, with the push just sent                          | **Sent twice**, with the same data: the change asks for a push of its key again. Between servers whose clocks are apart, that moment lasts as long as the difference.                                                                                                                            |
| Actions hold the rows of some pushes while their outcomes are saved                                                  | The other pushes of the batch are saved first, then the save waits for those rows, about a second for all of them together. When that isn't enough it gives up (`SERVER_BUSY`), and the next claim after the lease **sends each of them twice**, and no other.                                   |
| The save of the outcome fails: the connection is lost, or it hits a [time limit](../getting-started.md#setup)        | As if the server died after the send: **sent twice** after the lease. Maintenance that holds the work lock alone doesn't hold a save up: the dispatcher takes no work lock.                                                                                                                      |
| A server's clock is ahead of another's by more than the lease                                                        | **Sent twice**: it finds the other's claim ended, and claims the push again. It also sends what is due within that much early. A server [notices a clock that is far off](../getting-started.md#wrong-clock) and sends nothing more, but only at its next check.                                 |
| The server stops cleanly in the middle of a pass                                                                     | Sent once. Sends in progress finish and their outcomes are saved; what was claimed and not sent is given back, due at once, without counting an attempt. The same when its pack is [outdated](../getting-started.md#outdated-server) or its [clock is wrong](../getting-started.md#wrong-clock). |

Nothing is lost silently: a push that is never sent ends as `failed` or `skipped`, or [maintenance](pruning.md#notifications) deletes it once it is due longer than the margin ago.

### FCM

With a [service account's key](../getting-started.md#push-notifications) the server sends through Firebase Cloud Messaging (FCM), to Android, to iPhones by way of Apple, and to browsers. Each device gets a message of its own, with these fields as its `data`, every one a string:

| Field       | Value                                                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| `id`        | The push, the same for every try.                                                                                          |
| `type`      | The trigger, such as `attack.incoming`.                                                                                    |
| `baseId`    | The base it is about.                                                                                                      |
| `worldId`   | That base's home world.                                                                                                    |
| `data`      | The trigger's data as JSON in a string, such as `{"attackerBaseId":"…","arrivesAt":"2026-01-01T00:10:00.000Z"}`: parse it. |
| `createdAt` | When this version of its key was asked for, as ISO text.                                                                   |

There is no `notification` block and no text, so no phone shows anything by itself. Besides these fields an app may find some of Google's or Apple's own, such as `from`, `aps` and those that start with `google.` or `gcm.`; none has one of the names above.

**A client** does this with a message:

1. Drop it if it has seen its `id`, or a later `createdAt` for the same thing (for transfers to a base, a [later `arrivesAt` or, at the same one, a greater `transferId`](#transfers)).
2. Drop it if it is no use any more: its `expiresAt`, or an attack's `arrivesAt`, has passed.
3. Put `type` and `data` into words in the player's language, naming the base and its world, and show that as a local notification. Ignore a `type` it doesn't know: a newer server may send more.

It [registers](#devices) its FCM token at every start of the app, after every sign-in, and when Firebase says the token is a new one. On an iPhone that is the token Firebase gives, not Apple's.

**What an iPhone can't do.** iOS treats a push without text as a background update, and promises nothing for it:

- It may come late or not at all. Apple holds such pushes back to save the battery, and advises no more than two or three an hour. It takes none at high priority, so even an attack can't wake an iPhone at once.
- While one is held back, a newer one takes its place, whatever it is about.
- An app that the player closed by swiping it away gets none until they open it again, and neither does one with Background App Refresh turned off.

So on an iPhone these pushes are a help and no warning to rely on: the app reads the base when it opens. A warning that always shows needs a push with text, which the engine doesn't send.

**Priority and lifetime.** FCM keeps a message for a phone that is off, but not past the moment it helps nobody:

| Trigger                                                                                  | Wakes a sleeping Android phone | Kept until                    |
| ---------------------------------------------------------------------------------------- | ------------------------------ | ----------------------------- |
| `attack.incoming`, `rally.incoming`                                                      | yes                            | the `arrivesAt` of its `data` |
| `scout.incoming`                                                                         | yes                            | a day later                   |
| `alliance.invite`                                                                        | no                             | the `expiresAt` of its `data` |
| `job.done`, `march.returned`, `transfer.received`, `alliance.request`, `alliance.joined` | no                             | a day later                   |

Any push with an `expiresAt` is kept no longer than that, and none longer than 28 days, the most FCM allows. A try after the `arrivesAt` still goes to a phone that is on, and is kept for no other. One that doesn't wake a sleeping phone comes when the phone next wakes by itself, or is used. Show a notification for each push that does wake it: Android lowers the priority of an app that often wakes the phone and shows nothing.

**What FCM answers:**

| Answer                                                        | What happens                                                                                                                                                                                              |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| taken                                                         | Done for this device. Whether the phone got it, nobody tells.                                                                                                                                             |
| `UNREGISTERED`                                                | The token is dead: its device is forgotten. That is ordinary, as when an app is removed, so nothing is logged.                                                                                            |
| `SENDER_ID_MISMATCH`                                          | The token belongs to another Firebase project than the server's key. Not tried again, and the device is kept.                                                                                             |
| `INVALID_ARGUMENT`                                            | FCM can't take this message, for example as it holds more than 4096 bytes, or the token never was one. Not tried again for this device, which is kept.                                                    |
| `THIRD_PARTY_AUTH_ERROR`                                      | Apple or the browser's push service refuses the project's key. Not tried again, and the device is kept.                                                                                                   |
| `QUOTA_EXCEEDED`                                              | A pause as long as FCM says, or a minute. When the project sends too many: for all, and tried again. When this device gets too many: for it alone, and tried again only if no other device took the push. |
| `UNAVAILABLE`, `INTERNAL`                                     | Tried again.                                                                                                                                                                                              |
| `UNSPECIFIED_ERROR`, a code the server doesn't know, or none  | By the HTTP status. Tried again: 401 (with a new sign-in), 408, 429 and 500 or more. Not tried again, with the device kept: any other, such as 403.                                                       |
| none in time, no connection, or a sign-in that Google refuses | Tried again.                                                                                                                                                                                              |

- "Tried again" is the whole push, to every device of the account, [as for any send that fails](#sending); the client drops the second copy by its `id`. A push that isn't tried again counts as `sent`, also when FCM refused it for every device: the log says why.
- When FCM asks for time with a `Retry-After`, or answers 429, the server sends nothing until then (a minute if it doesn't say, an hour at most). When it is one device that gets too many messages, nothing goes to that one until then. The account's other devices get their pushes once each, and the busy one misses those; a push that no other took, as when it is the player's only phone, is tried again. Other players' pushes go on.
- **A long pause loses pushes.** One that is due during a pause counts as failed and is tried again as usual, 5 times in about 8 minutes. If the pause lasts longer than that, it is dropped.
- A server has at most 100 requests to FCM under way at once, each on a connection of its own; more wait their turn, within the 10 seconds of their send.

**In the log**, a warning `FCM didn't take a push` has the `reason`: one of the codes above, `HTTP <status>` for an answer without one, `TIMEOUT`, `UNREACHABLE`, or one that starts with `FCM token exchange` when the sign-in fails. Each reason is logged when it first comes up and then at most once an hour while it goes on, with the `count` since its last line. No line holds a token, the key or what Google wrote. [Getting started](../getting-started.md#push-notifications) says what to check for each.

### The loop and the route

A server with an adapter runs the dispatcher every `NOTIFICATIONS_POLL_SECONDS` (default 2; 0 turns the loop off on that server). Its claims, saves and dead-device cleanup use the **prompt lane**, the connection that [arrivals](../arrivals.md#connections) use too, never the one where maintenance may take minutes (see [conventions](../conventions.md)). The lane runs one unit at a time, in turn, and each of its loops waits for its own unit before it starts the next, so each unit of the arrivals worker waits for at most one of the dispatcher's, and the other way round. A unit of the dispatcher is short: a claim and dead-device cleanup pass over locked rows, a save waits for its rows about a second at most, and none takes the work lock. The sends hold no connection, so nobody waits for them. A unit of arrivals takes milliseconds as a rule, but one that is too slow may take its whole transaction limit, so beside a kind of arrival that always is, a push may go out up to 40 seconds late, and later when more than one batch is due.

The lease of 2 minutes covers the sends (10 seconds) and the save. That is one unit, and a second one for rows an action holds, and each may wait for one unit of arrivals: 40 seconds at most with the default limits (5 for a connection, `DATABASE_TRANSACTION_TIMEOUT_SECONDS`, 30, for its transaction, and 5 for a database that doesn't answer). With a transaction limit above 40 seconds the save may come after the lease, and another server may send the batch again. A boot logs the loops it started, and whether notifications are on.

`POST /maintenance/notifications` runs one pass at once and answers its counts: `{ sent, skipped, postponed, retried, failed, released, deadDevices }` (`skipped`: turned off, not enabled, expired, or without a device; `postponed`: waiting for its key's collapse window). It exists only on a server with an adapter and a `MAINTENANCE_TOKEN`, and takes `Authorization: Bearer <MAINTENANCE_TOKEN>` (401 otherwise). It counts as a request, with a connection of its own; it may run while the loop runs, on that server or another, as the claims never overlap.

## What is kept

A push stays until [maintenance](pruning.md#notifications) deletes it.
