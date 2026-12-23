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

| Trigger             | Pushed when                                    |
| ------------------- | ---------------------------------------------- |
| `attack.incoming`   | a march is on its way to attack the base.      |
| `scout.incoming`    | a scout is on its way to the base.             |
| `rally.incoming`    | a rally is on its way to the base.             |
| `job.done`          | a building, training or research job finishes. |
| `march.returned`    | a march is home again.                         |
| `transfer.received` | resources sent to the base arrive.             |
| `alliance.invite`   | an alliance invites the base.                  |
| `alliance.request`  | a base asks to join the base's alliance.       |
| `alliance.joined`   | the base joins an alliance.                    |

Each trigger takes these settings, both optional:

| Setting            | Meaning                                                                                                           | Default |
| ------------------ | ----------------------------------------------------------------------------------------------------------------- | ------- |
| `collapseSeconds`  | After a push, another of the same [key](#keys-and-collapsing) within this many seconds isn't sent. At most 86400. | 0       |
| `playerCanDisable` | Whether a player may [turn it off](#settings-of-a-base) for a base.                                               | true    |

A trigger the engine doesn't know, or any other key, stops the boot. `notifications.json` counts towards the pack's [version](versioning.md): change it, and the pack needs a new `version`.

The engine writes no trigger yet: the actions that cause them will (#132). This file, the settings and the devices are ready for them.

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

- **A device belongs to a session.** It gets the account's pushes while the session that registered it lasts. When the session [ends](accounts.md#ending-sessions) (logout, signed out everywhere, signed in elsewhere, a spent refresh token, a [ban](accounts.md#bans), a [deletion](accounts.md#deleting-an-account) that was asked for) or expires, the device gets nothing more, and it goes with its session when [maintenance](pruning.md#sessions) deletes that. A registration whose session ends while it waits is refused with `SESSION_REVOKED` and takes no token. So a client registers its device again after every sign-in: the device then belongs to the new session.
- **A token belongs to one device.** Registering a token that another device had, of this account or another, takes it from that device. So when a phone signs in to another account, the old account's pushes stop reaching it.
- Registering a device again replaces its platform and token.
- **An account has at most 10 devices** (`MAX_DEVICES_PER_ACCOUNT`). Registering another forgets the one registered longest ago, which most likely is a phone the player no longer has. Registering a device again counts as new.
- `DELETE /accounts/me/devices/:deviceId` forgets the device (204). It answers the same for a device the account doesn't have.

Both routes change something for a player, so each takes an [`Idempotency-Key`](../getting-started.md#sending-a-request-twice), as do `PUT` settings: a repeat gets the first answer and changes nothing, also when another request changed the settings or device in between. Each counts towards the account's [budget](rate-limits.md) of writes, and `GET` settings towards its reads. A device's registrations take turns: each locks the account's row, as a new [session](accounts.md#one-device-at-a-time) does. When an account's [deletion is carried out](accounts.md#when-it-is-carried-out), its devices and the settings of its bases go with it.
