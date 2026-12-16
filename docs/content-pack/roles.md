# Roles

```jsonc
// roles.json (one entry); the file is optional
{
    "id": "role-a",
    "grants": { "marches": 1 },
    "modifiers": [{ "stat": "atk", "percent": 50, "when": "attacking" }],
}
```

`effects` (optional) holds effects from a fixed set shared by roles and [VIP](vip.md); an unknown `type` fails validation. The colony sums each effect type across all sources:

| Effect          | Fields    | What it does                                                                                                                                                                                                                |
| --------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `load`          | `percent` | The colony's marches carry `percent` % more when they plunder a colony (see [Attacking colonies](attacking-colonies.md)) or gather at a node (see [Gathering](gathering.md)). Several `load` effects add up; at least -100. |
| `gatherSpeed`   | `percent` | The colony's marches gather `percent` % faster at a node (see [Gathering](gathering.md)). Several add up; at least -100 each, and a march never gathers slower than 1 % of the node's rate.                                 |
| `transferTax`   | `percent` | Adds percentage points to the default [transfer](transfers.md) tax. Several add up, and the total tax stays between 0 and 100 %.                                                                                            |
| `transferSpeed` | `percent` | Changes the default [transfer](transfers.md) speed by `percent` %. Several add up; at least -100 each, and effective speed stays at least 1 % of the default.                                                               |
| `scoutSpeed`    | `percent` | Changes the default [scout](scouting.md) speed by `percent` %. Several add up; at least -100 each, and effective speed stays at least 1 % of the default.                                                                   |

A role is an account class: each colony picks one (`POST /colonies/:id/role`), and the pack names and themes them. A colony starts with no role (`role: null`) and picks one once; switching isn't supported yet (`ROLE_ALREADY_CHOSEN`, 409), and an id the pack doesn't have is `UNKNOWN_ROLE` (400). A role's `grants` add to the colony's like a building level's, and its `modifiers` (same shape as research's) apply to the colony's units in every fight, filtered by their `when`: they are copied onto a march when it is sent, with the building, research and perk modifiers.
