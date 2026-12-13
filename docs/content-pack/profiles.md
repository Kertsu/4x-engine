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

Declare at least one default avatar. Cosmetic IDs are unique within avatars or frames and are mapped to art by the client. Omit `mottoMaxLength` to disable mottos. `bannedNamePatterns` are Unicode, case-insensitive regular expressions checked against names and mottos. Rename cost accepts pack resources and items, either or both; `{}` is free.
