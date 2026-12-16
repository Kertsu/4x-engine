import type { Base } from "../base/base.js";

/**
 * One stint of a base in a world (a shard, server or any other set of bases an operator
 * pits against others); `leftAt` is null while it lasts. Kept after it ends, so a fact records
 * the world the base was in when it landed.
 */
export type WorldStint = { worldId: string; joinedAt: Date; leftAt: Date | null };

/**
 * The world in `stints` at `at`, or null outside one. A stint covers `(joinedAt, leftAt]`, as an
 * alliance stint does: a change made at `now` takes effect just after it.
 */
export function worldAt(stints: Array<WorldStint>, at: Date): string | null {
    const stint = stints.find(
        (candidate) =>
            candidate.joinedAt < at && (candidate.leftAt === null || at <= candidate.leftAt)
    );

    return stint?.worldId ?? null;
}

/**
 * Puts a base already settled to `now` in `worldId` (null: in none) from `now` on: ends its
 * current stint and opens the next. Earlier stints are kept. Returns the base unchanged when it
 * is in that world already.
 */
export function assignWorld(base: Base, worldId: string | null, now: Date): Base {
    const current = base.worlds.find((stint) => stint.leftAt === null);
    if ((current?.worldId ?? null) === worldId) {
        return base;
    }

    const ended = base.worlds.map((stint) =>
        stint === current ? { ...stint, leftAt: now } : stint
    );
    const worlds = worldId === null ? ended : [...ended, { worldId, joinedAt: now, leftAt: null }];

    return { ...base, worlds };
}
