# Colony profiles

`profile.json` is optional. Without it, the engine provides avatar `default`, no frames or mottos, and a name length of 3–16. Rename costs and cooldown default to zero; a `rename: 1` grant is still required.

```json
{
    "avatars": [{ "id": "basic", "default": true }, { "id": "veteran" }],
    "frames": [{ "id": "border", "default": true }],
    "nameMinLength": 3,
    "nameMaxLength": 16,
    "mottoMaxLength": 80,
    "bannedNamePatterns": ["forbidden"],
    "renameCost": { "resources": { "gems": 10 }, "items": { "rename-token": 1 } },
    "renameCooldownSeconds": 86400
}
```

Declare at least one default avatar. Cosmetic IDs are unique within avatars or frames and are mapped to art by the client. Omit `mottoMaxLength` to disable mottos. `bannedNamePatterns` are Unicode, case-insensitive regular expressions checked against names, mottos and [alliance](alliances.md#identity) names. Rename cost accepts pack resources and items, either or both; `{}` is free.

## Names

The colony, not the account, owns the profile. Founding and backfill copy the trimmed account label without imposing player rename length or character limits. Blank labels become `Colony-<first eight ID characters>`; founding uses the same fallback for labels blocked by moderation. The SQL backfill preserves legacy labels without pack moderation. Names are unique within a group, with ungrouped colonies sharing one namespace. The database compares lowercased, trimmed names; clashes on founding and backfill append the first available `#2`, `#3`, and so on. Backfill reserves unsuffixed originals before resolving duplicates, with the lowest colony ID keeping the unsuffixed name. Later renames and group changes that would clash fail with `NAME_TAKEN`.

A player rename accepts Unicode letters and decimal digits, spaces, `_`, and `-`, within the pack's code point limits after trimming. A different name (even a case-only change) needs the `rename` grant, sufficient resources and items, and an elapsed cooldown measured from the last paid or free player rename. An unchanged name does not charge, start a cooldown, or score a fact. Old names are available immediately. Successful player renames emit `colony.renamed` with `oldName` and `newName` for events and quests.

## Cosmetics and motto

Defaults are free for everyone. Other cosmetics unlock permanently by using [unlock items](items.md). Changing avatar, frame, or motto is free and needs no rename grant. `null` clears a frame or motto. An unequipped avatar uses the first pack default; an unequipped frame is absent.

Operators can reset a colony's name to `Colony-<first eight ID characters>` (using a suffix if needed) and clear its motto. This does not spend anything, change the player cooldown, or score a rename. It files an unread `colony.profile.reset` report for that colony.

## Public display

Map colony markers and alliance member lists include the same public profile as the profile endpoint: `{ colonyId, name, avatar, frame, motto, allianceTag }`. It reflects current state: `allianceTag` is the live [tag](alliances.md#tags) of the colony's alliance, or null for a colony in no alliance or in one without a tag (always, in a pack without `allianceTag`).

Scout, attack, rally and reinforcement reports store `payload.profiles`, a map from colony ID to `{ name, avatar, allianceTag }`. Identities are taken at the report's `at`, not when the inbox is opened; `allianceTag` is the [tag](alliances.md#tags) of the colony's alliance then, or null outside an alliance or without a tag, even when the tag has changed or the alliance has disbanded since, and a tag change at exactly `at` still shows the earlier tag. A profile edit or operator reset preserves the previous identity for reports dated through that instant, even if they settle later. Saved reports never change on rename or avatar change. Reports already saved before this feature have no snapshot, and reports saved before alliance tags have no `allianceTag`.
