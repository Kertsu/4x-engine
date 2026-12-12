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
            "buildHelpBonusSeconds": 10,
        },
    ],
}
```

`levels[i]` is level i + 1. Starting a level deducts its `cost` and takes `researchSeconds`; it finishes lazily, like a build. `requires` lists settled building and research levels (a level can't require its own research at that level or higher). The research queue runs up to `researchQueues` jobs at once (`RESEARCH_BUSY`), and the same research can't be queued twice (`ALREADY_QUEUED`). Finished research files no report. `tab` is an optional, opaque group id for clients that show research in tabs, each holding a tree; the engine ignores it. A tree is expressed through `requires`, and gating a tab or the whole screen behind a research building is done by listing that building in each level's `requires`. Layout (icons, positions) belongs to the client.

Like a building, a research counts only its current level: its `grants` add to the colony's, and its `modifiers` (same shape as `resolveCombat`'s) apply to the colony's units when they fight: on its marches, and when it defends against another colony. Its optional `buildHelpBonusSeconds` adds to each alliance build help the colony receives (see [Alliances](alliances.md)).

Research cannot grant [resource storage](README.md#resources); a `storage` field on a research level fails boot.
