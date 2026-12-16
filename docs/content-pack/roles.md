# Roles

```jsonc
// roles.json (one entry); the file is optional
{
    "id": "role-a",
    "grants": { "marches": 1 },
    "modifiers": [{ "stat": "atk", "percent": 50, "when": "attacking" }],
}
```

`effects` (optional) holds effects from a fixed set shared by roles, [VIP](vip.md) levels, [building levels](README.md#buildings-and-units) and [research](research.md) levels; an unknown `type` fails validation, and so does a `percent` above 1,000,000. The base sums each effect type across all its sources: its role, its VIP level, each building's current level (once per built copy, at that copy's level) and each research's current level. Earlier levels don't stack, a level without `effects` adds nothing, and a pack without any `effects` works as before. Effects are read from the base as it is when they are used. Those of a march, rally deployment, transfer or scout are fixed when it is sent: a level that finishes before it leaves counts, and one that finishes while it is out changes nothing for it.

| Effect          | Fields                           | What it does                                                                                                                                                                                                                                                                                                                                  |
| --------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `load`          | `percent`                        | The base's marches carry `percent` % more when they plunder a base (see [Attacking bases](attacking-bases.md)) or gather at a node (see [Gathering](gathering.md)). Several `load` effects add up; at least -100.                                                                                                                             |
| `gatherSpeed`   | `percent`, `resource` (optional) | The base's marches gather `percent` % faster at a node (see [Gathering](gathering.md)); with `resource`, only at nodes of that resource. At a node, the effects without `resource` and those for its resource add up; at least -100 each, and a march never gathers slower than 1 % of the node's rate. An unknown `resource` stops the boot. |
| `transferTax`   | `percent`                        | Adds percentage points to the default [transfer](transfers.md) tax. Several add up, and the total tax stays between 0 and 100 %.                                                                                                                                                                                                              |
| `transferSpeed` | `percent`                        | Changes the default [transfer](transfers.md) speed by `percent` %. Several add up; at least -100 each, and effective speed stays at least 1 % of the default.                                                                                                                                                                                 |
| `scoutSpeed`    | `percent`                        | Changes the default [scout](scouting.md) speed by `percent` %. Several add up; at least -100 each, and effective speed stays at least 1 % of the default.                                                                                                                                                                                     |

A role is an account class: each base picks one (`POST /bases/:id/role`), and the pack names and themes them. A base starts with no role (`role: null`) and picks one once; switching isn't supported yet (`ROLE_ALREADY_CHOSEN`, 409), and an id the pack doesn't have is `UNKNOWN_ROLE` (400). A role's `grants` add to the base's like a building level's, and its `modifiers` (same shape as research's) apply to the base's units in every fight, filtered by their `when`: they are copied onto a march when it is sent, with the building, research and perk modifiers.
