# Research

```jsonc
// research.json (one entry); the file is optional
{
    "id": "research-a",
    "tab": "tab-a",
    "levels": [
        {
            "cost": { "food": 400 },
            "researchSeconds": 600,
            "requires": [
                { "buildingId": "hall", "level": 2 },
                { "researchId": "research-b", "level": 1 },
            ],
            "grants": { "marches": 1, "researchQueues": 1 },
            "modifiers": [{ "stat": "atk", "percent": 10, "when": "attacking" }],
            "effects": [{ "type": "gatherSpeed", "percent": 10 }],
            "buildHelpBonusSeconds": 10,
            "power": 200,
        },
    ],
}
```

`levels[i]` is level i + 1, and a patch [can only add levels at the end](versioning.md#lists-only-grow). Starting a level deducts its `cost` and takes `researchSeconds`; it finishes lazily, like a build. `requires` lists the [requirements](README.md#requirements) that must be met before the level can start (`PREREQUISITE_NOT_MET`). The research queue runs up to `researchQueues` jobs at once (`RESEARCH_BUSY`), and the same research can't be queued twice (`ALREADY_QUEUED`). Finished research files no report. `tab` is an optional, opaque group id for clients that show research in tabs, each holding a tree; the engine ignores it. A tree is expressed through `requires`, and gating a tab or the whole screen behind a research building is done by listing that building in each level's `requires`. Layout (icons, positions) belongs to the client.

Like a building, a research counts only its current level: its `grants` add to the base's, and its `modifiers` (same shape as `resolveCombat`'s) apply to the base's units when they fight: on its marches, and when it defends against another base. Its optional `effects` add to the base's [effects](roles.md), like a role's. Its optional `buildHelpBonusSeconds` adds to each alliance build help the base receives (see [Alliances](alliances.md)), and its optional `power` counts towards the base's [power](power.md).

Research cannot grant [resource storage](README.md#resources); a `storage` field on a research level fails boot.

A [retired](versioning.md#retiring-an-entry) research can't start a level (`RETIRED`, 409). Its finished levels keep their grants, modifiers and effects and still meet `requires`, and a level already running finishes.
