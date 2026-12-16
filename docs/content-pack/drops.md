# Drop tables

A drop table is a named list of possible rewards with their chances. The pack decides what rolls on one; the engine has no word for an egg, a crate or a chest.

```jsonc
// drops.json; the file is optional, and can be a folder
[
    {
        "id": "golden-egg",
        "entries": [
            { "id": "rare-hero", "weight": 3, "reward": { "items": { "hero-scroll": 1 } } },
            { "id": "speedups", "weight": 27, "reward": { "items": { "speedup-1m": 5 } } },
            { "id": "dust", "weight": 69, "reward": { "resources": { "food": 500 } } },
            { "id": "nothing", "weight": 1, "reward": {} },
        ],
    },
]
```

| Field      | Meaning                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`       | The table, a lowercase slug, unique among tables.                                                                                                                                                 |
| `showOdds` | Optional, default `true`. `false` keeps the table's chances from players. Tables that are for sale can't hide them.                                                                               |
| `entries`  | At least one. Each has an `id`, unique within its table, a `weight` and a `reward`.                                                                                                               |
| `weight`   | A whole number from 1. An entry comes up for its share of the table's weights: 3 out of 3 + 27 + 69 + 1 = 100 is 3%.                                                                              |
| `reward`   | `{ resources?, items? }` with known ids and positive whole amounts, like a store offer's, each at most 900,719,925,474 so that 10,000 rolls stay a safe whole number. It may be `{}`, for a miss. |

Boot fails with `INVALID_CONTENT_PACK` for a repeated table or entry id, a table without entries, a weight that isn't a whole number from 1, an unknown resource or item, an amount above 900,719,925,474, any other field, a table whose weights add up to more than 281,474,976,710,655 (2^48 − 1, the most the random source rolls from), and a chance that players would see as 0% (below).

Prefer giving items to plain resources: resources past a storage cap are lost, while items are always kept in full.

## Rolling

Each roll is one whole number from 0 up to the sum of the weights, from the engine's random source: cryptographically secure on a server, fixed in tests. Every number stands for exactly one entry, the entries taking their weight's worth of numbers in their order, so each entry comes up for exactly its share and nothing is biased. Nothing a client sees or sends decides a roll.

## Chances

The chance the engine shows for an entry is its weight out of the sum of the table's weights, in percent, rounded half up to 4 decimals: 1 out of 3 is `33.3333`. It is worked out from the same weights that are rolled, so it can't drift from them. The chances of a table add up to 100 within that rounding.

An entry whose chance would round to `0` can still come up, so a table that shows its chances may not have one: its weight must be at least one two-millionth of the sum (a chance of 0.00005% shows as `0.0001`). Boot fails otherwise. A table with `showOdds: false` may have such an entry.

`drops.json` is a file that only servers read, as if it were listed in [`serverOnly`](versioning.md#packjson), since it can hold the chances of a hidden table.
