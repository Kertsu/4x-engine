import type { ContentPack } from "./content.js";
import { defineErrors } from "./errors.js";

export const AllianceErrors = defineErrors({
    ALREADY_IN_ALLIANCE: "conflict",
    NOT_IN_ALLIANCE: "conflict",
    ALLIANCE_FULL: "conflict",
    NOT_LEADER: "conflict",
    UNKNOWN_ALLIANCE: "not_found",
    UNKNOWN_MEMBER: "invalid",
});

/**
 * A group of colonies that don't fight each other. A colony is in at most one alliance. Members
 * are in join order; the leader is one of them and is the only one who can kick.
 */
export type Alliance = {
    id: string;
    name: string;
    leaderColonyId: string;
    members: { colonyId: string; joinedAt: Date }[];
    createdAt: Date;
};

/**
 * One stint of a colony in an alliance; `leftAt` is null while it lasts. Kept after it ends, so a
 * replay can ask who was allied at any moment it covers.
 */
export type Membership = {
    colonyId: string;
    allianceId: string;
    joinedAt: Date;
    leftAt: Date | null;
};

/**
 * The colony's alliance at `at`. A stint covers `(joinedAt, leftAt]`: a change made at `now` takes
 * effect just after it, because a read at `now` may already have replayed an arrival at `now`.
 */
export function allianceAt(history: Membership[], colonyId: string, at: Date): string | null {
    const m = history.find(
        (x) => x.colonyId === colonyId && x.joinedAt < at && (x.leftAt === null || at <= x.leftAt)
    );
    return m?.allianceId ?? null;
}

/**
 * Whether colonies `a` and `b` are on the same side at `at`: then an arrival of one doesn't fight
 * the other, at a node or at its colony.
 */
export type Allied = (a: string, b: string, at: Date) => boolean;
export const sameColony: Allied = (a, b) => a === b;

/**
 * One colony, or two in the same alliance at `at`, from `history` (every stint of both).
 * Membership changes are dated when they are made and never rewrite the past, so every reader gets
 * the same answer for any moment it replays.
 */
export const alliedBy =
    (history: Membership[]): Allied =>
    (a, b, at) => {
        if (a === b) {
            return true;
        }
        const side = allianceAt(history, a, at);
        return side !== null && side === allianceAt(history, b, at);
    };

/** A new alliance with its founder as the only member and leader. */
export function createAlliance(
    a: { id: string; name: string },
    colonyId: string,
    now: Date
): Alliance {
    return {
        ...a,
        leaderColonyId: colonyId,
        members: [{ colonyId, joinedAt: now }],
        createdAt: now,
    };
}

/**
 * Adds a colony that is in no alliance (the caller checks). ALLIANCE_FULL once it has the pack's
 * `allianceSize` members, if set.
 */
export function joinAlliance(pack: ContentPack, a: Alliance, colonyId: string, now: Date) {
    if (a.members.some((m) => m.colonyId === colonyId)) {
        throw AllianceErrors.ALREADY_IN_ALLIANCE();
    }
    const cap = pack.colony.allianceSize;
    if (cap !== undefined && a.members.length >= cap) {
        throw AllianceErrors.ALLIANCE_FULL(`at most ${cap} members`);
    }
    return { ...a, members: [...a.members, { colonyId, joinedAt: now }] };
}

/**
 * Removes a member. A leaving leader hands over to the longest-standing member left; the last
 * member leaving disbands the alliance (null).
 */
export function leaveAlliance(a: Alliance, colonyId: string): Alliance | null {
    if (!a.members.some((m) => m.colonyId === colonyId)) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }
    const members = a.members.filter((m) => m.colonyId !== colonyId);
    if (members.length === 0) {
        return null;
    }
    const leaderColonyId = a.leaderColonyId === colonyId ? members[0].colonyId : a.leaderColonyId;
    return { ...a, members, leaderColonyId };
}

/** The leader removes another member: NOT_LEADER otherwise, UNKNOWN_MEMBER for a non-member. */
export function kickMember(a: Alliance, by: string, colonyId: string): Alliance {
    if (a.leaderColonyId !== by) {
        throw AllianceErrors.NOT_LEADER();
    }
    if (colonyId === by || !a.members.some((m) => m.colonyId === colonyId)) {
        throw AllianceErrors.UNKNOWN_MEMBER("not a member the leader can kick");
    }
    return leaveAlliance(a, colonyId)!;
}
