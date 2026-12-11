# Timed events

An event is a template in the pack (`events.json`) that scores **facts**, plus **windows** in the database that say when it runs. Nothing ticks: a window's state and a colony's points are worked out when they are read or settled.

## Facts

During a settle the engine records generic facts at the moment they land (`occurredAt`), with the colony's alliance at that moment. Each kind declares typed attributes, and rules are checked against them when the server boots.

| Kind                 | Attributes                                                     | Recorded                                                                                                                                                                             |
| -------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resource.gathered`  | `resourceId` (string), `amount` (number), `nodeLevel` (number) | When a gathering march comes home (its `returnsAt`), once per resource it brought. `amount` is what it gathered, before storage caps; `nodeLevel` is the node's `level` (default 1). |
| `building.upgraded`  | `buildingId` (string), `level` (number)                        | When a build finishes (its `endsAt`); `level` is the level it reached.                                                                                                               |
| `unit.trained`       | `unitId` (string), `count` (number)                            | When a training job finishes, with the units it trained. Heals record nothing.                                                                                                       |
| `research.completed` | `researchId` (string), `level` (number)                        | When research finishes; `level` is the level it reached.                                                                                                                             |

A fact counts when it lands, not when the march was sent or the job started, so a march sent (or a build started) before a window that finishes inside it scores there. A finished build or research counts toward `requires` for its own fact.

## Templates

```json
[
    {
        "id": "gather-sprint",
        "durationSeconds": 3600,
        "claimSeconds": 600,
        "requires": [{ "buildingId": "storehouse", "level": 1 }],
        "rules": [
            {
                "on": "resource.gathered",
                "where": { "resourceId": "beta" },
                "points": { "per": "amount", "each": 10, "points": 1 }
            },
            { "on": "resource.gathered", "where": { "nodeLevel": { "min": 2 } }, "points": 5 }
        ],
        "tiers": [
            { "points": 10, "reward": { "resources": { "alpha": 50 } } },
            { "points": 25, "reward": { "items": { "speedup-1m": 2 } } }
        ]
    }
]
```

- `durationSeconds`: a window's default length.
- `claimSeconds` (default 0): how long after a window ends its tiers can still be claimed.
- `requires` (optional): building or research levels, the same shape as research requirements. A fact scores only if the colony meets them at the fact's moment; settle applies completions in time order, so a build that finished earlier counts.
- `rules`: each is `{ on, where?, points }`. `on` is a fact kind. `where` keys are top-level attributes, all ANDed; a value is a scalar (exact match), an array (one of) or `{ min?, max? }` (inclusive, numbers only). `points` is a number (flat per fact) or `{ per, each = 1, points }`, worth `floor(fact[per] / each) × points`, floored per fact with no carry to the next. Every matching rule adds.
- `tiers`: personal tiers, lowest first, with rising `points` thresholds. `reward` is `{ resources?, items? }`.

Boot fails for an unknown fact kind, a `where` key or `per` that isn't an attribute of it, a value of the wrong type, a `per` that isn't a number, unknown ids in `requires` or rewards, or tier points that don't rise.

## Windows

A window is `{ id, templateId, startsAt, endsAt, createdAt }`, scheduled by an operator through `/admin/event-windows` (see [Getting started](../getting-started.md)). It may not start in the past, and can be deleted only while upcoming. Windows may overlap; a fact scores in every window that contains it.

Its state is `upcoming` before `startsAt`, `active` until `endsAt`, `ended` until `endsAt + claimSeconds`, then `closed`. A fact counts in windows with `startsAt ≤ occurredAt < endsAt`.

## Points, claims and delivery

A colony's points per window are counters (`event_progress`), added to when a settle records a fact, because pruning later deletes the arrival rows the facts came from. A colony claims a reached tier while the window is `active` or `ended`; each tier at most once (`event_claims`). Resources are credited up to the storage caps, as gathering does.

At `endsAt + claimSeconds`, the colony's next settle credits every reached tier it hasn't claimed, at once, and files one `event.rewarded` report (id `event:<windowId>`, dated then) with payload `{ eventId, templateId, points, tiers, reward: { resources, items } }`. This happens once; a colony with nothing left to deliver gets no report.

A colony loads, with its state, the windows that can still change for it: those ending after its last settle, and those it has points in that are not delivered yet.
