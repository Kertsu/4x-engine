# Base profiles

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
    "renameCooldownSeconds": 86400,
    "levelBuildingId": "hall"
}
```

`levelBuildingId` names the building whose level is the base's level where another player sees one: for now only when a player tries to link an identity of the base's account (see [linking](accounts.md#linking-and-switching)). It is the highest finished level among the base's copies of that building, as last saved. Without it, a base has no level there (null). An unknown building id stops the boot.

Declare at least one default avatar. Cosmetic IDs are unique within avatars or frames and are mapped to art by the client. Omit `mottoMaxLength` to disable mottos. `bannedNamePatterns` are Unicode, case-insensitive regular expressions checked against names, mottos and [alliance](alliances.md#identity) names. Rename cost accepts pack resources and items, either or both; `{}` is free. Because every base must be able to get a [fallback name](#names) a rename would accept, the pack is rejected at load when `nameMaxLength` is below 6 or `nameMinLength` above 6 (the length of `Base-` and one ID character), when a banned pattern matches one of the shortest fallback names `Base-0` to `Base-f`, or when one of those has no allowed [clash name](#names) with a one-digit (2 to 9), a two-digit (10 to 99) or a three-digit (100 to 999) number. The check builds the clash names founding would build for the pack's limits. A game that bans every digit, every hyphen or every space in names can't run on the engine; `69`, `88`, `420`, `666`, `1488` and `\d{4}` are fine, while `\d\d`, `\d{3}` and, at `nameMaxLength` 6, 7 and 8, `^[a-z]+ \d+$` are refused.

## Names

The base, not the account, owns the profile, and its name is the only public name: an account has none. Founding always names the base `Base-<ID prefix>`, its fallback name, and a player chooses another with a rename. The prefix has up to eight ID characters, fewer when `nameMaxLength` leaves less room, and at least one. When a banned pattern matches the fallback name, shorter prefixes are tried, down to one ID character. Bases named before founding followed these rules keep their names until they are renamed.

Names are unique within a base's [home world](worlds.md#home-world); bases of different worlds may share one. The database compares lowercased, trimmed names. When a founding or an operator reset finds its name taken, it tries `<name> 2`, `<name> 3`, and so on. The name is cut so the whole fits `nameMaxLength`, at whole visible characters and without a trailing space before the number. If that candidate isn't a name a rename would accept (too short after the cut, or banned), shorter cuts are tried, then cuts of the fallback name; if none passes, that number is skipped (with `bannedNamePatterns: ["69"]`, `Player 68` is followed by `Player 70`). The engine never gives a base a name a rename would refuse. Two foundings or resets that want the same name at the same moment both succeed: the one that commits second gets the next suffix. Numbers run out after 1000 skipped numbers in a row, or when the number alone leaves no room for one character of the name. So with `\d{4}`, which bans every number from 1000 on, the 1000th base that wants the same name and every one after it run out. A pattern that bans most numbers, but not all of one length, also boots and runs out sooner: `\d[1-9]` leaves 2 to 9 and 10, 20, … 90, 100, 200, …, so the 38th base that wants the same name runs out (the 37th at `nameMaxLength` 6). Then the name ends in a space and random consonants instead, so that they spell no words: four the first time (`Player bkdf`), one more after each clash (`Player tnwzr`), as long as one character of the name is left (at `nameMaxLength` 6 the name is cut to one character and the letters stay at four: `P bkdf`). The name is cut as for numbers, and the whole name must pass the same rules. Each consonant is drawn from those with which the name so far passes, so a pack that bans most of them still gets the few it leaves, and one that bans a run of four consonants (`[b-df-hj-np-tv-z]{4}`) gets three. When 20 endings of one length find no name that passes, the try takes one letter fewer, down to one. Each try with letters is a transaction of its own, and none walks through the numbers again, so once the numbers are used up a founding finds a free name in a few tries. A founding or reset fails with `CONFLICT` (409) after 10 tries with letters, or when no ending of consonants passes, as with a pack that bans letters after a space (` \p{L}+$`). The walk through the taken numbers before the letters stays: every base from the 1000th on that wants the same name with `\d{4}` first tries 998 taken numbers, one transaction each. In a pack with a small `nameMaxLength`, bases that get the fallback name share few names (`Base 2`, `Bas 10`, `Ba 100`, …), so foundings retry through the taken numbers one transaction each and slow down, until about 10 000 such names are taken (at `nameMaxLength` 6), and the letters follow. There all bases that get the fallback name share one counter, so with `\d{4}` they take letters from about the 1000th such base at `nameMaxLength` 6 and the 1250th at 7. Later renames that would clash fail with `NAME_TAKEN`.

The SQL backfill that created profiles copied the trimmed account labels without pack moderation or rename limits, using `Base-<first eight ID characters>` for blank labels. It reserved unsuffixed originals before resolving duplicates, with the lowest base ID keeping the unsuffixed name, and appended the first available `#2`, `#3`, and so on to the others.

A player rename accepts Unicode letters and decimal digits, spaces, `_`, and `-`, within the pack's code point limits after trimming. A different name (even a case-only change) needs the `rename` grant, sufficient resources and items, and an elapsed cooldown measured from the last paid or free player rename. An unchanged name does not charge, start a cooldown, or score a fact. Old names are available immediately. Successful player renames emit `base.renamed` with `oldName` and `newName` for events and quests.

## Cosmetics and motto

Defaults are free for everyone. Other cosmetics unlock permanently by using [unlock items](items.md). Changing avatar, frame, or motto is free and needs no rename grant. `null` clears a frame or motto. An unequipped avatar uses the first pack default; an unequipped frame is absent.

Operators can reset a base's name to its [fallback name](#names), suffixed the same way when it is taken, and clear its motto. This does not spend anything, change the player cooldown, or score a rename. It files an unread `base.profile.reset` report for that base.

## Public display

Map base markers and alliance member lists include the same public profile as the profile endpoint: `{ baseId, name, avatar, frame, motto, allianceTag }`. It reflects current state: `allianceTag` is the live [tag](alliances.md#tags) of the base's alliance, or null for a base in no alliance or in one without a tag (always, in a pack without `allianceTag`).

Scout, attack, rally and reinforcement reports store `payload.profiles`, a map from base ID to `{ name, avatar, allianceTag }`. Identities are taken at the report's `at`, not when the inbox is opened; `allianceTag` is the [tag](alliances.md#tags) of the base's alliance then, or null outside an alliance or without a tag, even when the tag has changed or the alliance has disbanded since, and a tag change at exactly `at` still shows the earlier tag. A profile edit or operator reset preserves the previous identity for reports dated through that instant, even if they settle later. Saved reports never change on rename or avatar change. Reports already saved before this feature have no snapshot, and reports saved before alliance tags have no `allianceTag`.
