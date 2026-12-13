import type { Colony } from "../colony/colony.js";

/**
 * One stint of a colony in a group (a shard, server or any other set of colonies an operator
 * pits against others); `leftAt` is null while it lasts. Kept after it ends, so a fact records
 * the group the colony was in when it landed.
 */
export type GroupStint = { groupId: string; joinedAt: Date; leftAt: Date | null };

/**
 * The group in `stints` at `at`, or null outside one. A stint covers `(joinedAt, leftAt]`, as an
 * alliance stint does: a change made at `now` takes effect just after it.
 */
export function groupAt(stints: Array<GroupStint>, at: Date): string | null {
    const stint = stints.find(
        (candidate) =>
            candidate.joinedAt < at && (candidate.leftAt === null || at <= candidate.leftAt)
    );

    return stint?.groupId ?? null;
}

/**
 * Puts a colony already settled to `now` in `groupId` (null: in none) from `now` on: ends its
 * current stint and opens the next. Earlier stints are kept. Returns the colony unchanged when it
 * is in that group already.
 */
export function assignGroup(colony: Colony, groupId: string | null, now: Date): Colony {
    const current = colony.groups.find((stint) => stint.leftAt === null);
    if ((current?.groupId ?? null) === groupId) {
        return colony;
    }

    const ended = colony.groups.map((stint) =>
        stint === current ? { ...stint, leftAt: now } : stint
    );
    const groups = groupId === null ? ended : [...ended, { groupId, joinedAt: now, leftAt: null }];

    return { ...colony, groups };
}
