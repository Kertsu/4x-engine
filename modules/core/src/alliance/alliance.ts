import type { ContentPack } from "../content/content-pack.js";
import { addSeconds } from "../shared/time.js";
import { AllianceErrors } from "./alliance-errors.js";

export type AllianceMember = { colonyId: string; joinedAt: Date };

/**
 * A group of colonies that don't fight each other. A colony is in at most one alliance. Members
 * are in join order; the leader is one of them and is the only one who can kick.
 */
export type Alliance = {
    id: string;
    name: string;
    leaderColonyId: string;
    members: AllianceMember[];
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
 * A colony's ask to join an alliance, waiting for its leader. A colony has at most one; it goes
 * when approved, rejected or cancelled, when the colony joins or founds any alliance, and when the
 * alliance disbands.
 */
export type JoinRequest = { colonyId: string; allianceId: string; requestedAt: Date };

/**
 * Whether two colonies are on the same side at `at`: then an arrival of one doesn't fight the
 * other, at a node or at its colony.
 */
export type Allied = (colonyId: string, otherColonyId: string, at: Date) => boolean;

/** No alliances: a colony is only on its own side. */
export const sameColony: Allied = (colonyId, otherColonyId) => colonyId === otherColonyId;

/**
 * The colony's alliance at `at`. A stint covers `(joinedAt, leftAt]`: a change made at `now` takes
 * effect just after it, because a read at `now` may already have replayed an arrival at `now`.
 */
export function allianceAt(history: Membership[], colonyId: string, at: Date): string | null {
    const stint = history.find(
        (membership) =>
            membership.colonyId === colonyId &&
            membership.joinedAt < at &&
            (membership.leftAt === null || at <= membership.leftAt)
    );

    return stint?.allianceId ?? null;
}

/**
 * One colony, or two in the same alliance at `at`, from `history` (every stint of both).
 * Membership changes are dated when they are made and never rewrite the past, so every reader gets
 * the same answer for any moment it replays.
 */
export function alliedBy(history: Membership[]): Allied {
    return (colonyId, otherColonyId, at) => {
        if (colonyId === otherColonyId) {
            return true;
        }

        const alliance = allianceAt(history, colonyId, at);

        return alliance !== null && alliance === allianceAt(history, otherColonyId, at);
    };
}

/**
 * When the colony may next found, ask to join or join an alliance: the pack's
 * `allianceCooldownSeconds` after its latest stint in `history` ended. Null when there is no wait:
 * no cooldown set, or no ended stint.
 */
export function cooldownEndsAt(
    pack: ContentPack,
    history: Membership[],
    colonyId: string
): Date | null {
    const seconds = pack.colony.allianceCooldownSeconds;
    const lastLeftAt = Math.max(
        ...history.flatMap((membership) =>
            membership.colonyId === colonyId && membership.leftAt
                ? [membership.leftAt.getTime()]
                : []
        )
    );

    return seconds === undefined || lastLeftAt === -Infinity
        ? null
        : addSeconds(new Date(lastLeftAt), seconds);
}

/**
 * Throws `ALLIANCE_COOLDOWN` while `now` is before cooldownEndsAt; from that moment on the colony
 * is free.
 */
export function requireCooldownOver(
    pack: ContentPack,
    history: Membership[],
    colonyId: string,
    now: Date
): void {
    const endsAt = cooldownEndsAt(pack, history, colonyId);
    if (endsAt && now < endsAt) {
        throw AllianceErrors.ALLIANCE_COOLDOWN(`until ${endsAt.toISOString()}`);
    }
}

/**
 * The cut for pruning stints: those that ended before it can't matter again. Replays only ask who
 * was allied at the node arrivals left and at attacks whose result isn't stored yet, and a
 * cooldown only reads stints that ended within it (from `now` minus `allianceCooldownSeconds`).
 * The cut is the earliest of those and `horizon`.
 */
export function membershipPruneBefore(
    pack: ContentPack,
    now: Date,
    limits: { horizon: Date; earliestNodeArrival: Date | null; earliestPendingAttack: Date | null }
): Date {
    const cooldownStart = addSeconds(now, -(pack.colony.allianceCooldownSeconds ?? 0));
    const stillAsked = [
        limits.horizon,
        limits.earliestNodeArrival,
        limits.earliestPendingAttack,
        cooldownStart,
    ];

    return new Date(Math.min(...stillAsked.flatMap((date) => (date ? [date.getTime()] : []))));
}

/** A new alliance with its founder as the only member and leader. */
export function createAlliance(
    details: { id: string; name: string },
    founderColonyId: string,
    now: Date
): Alliance {
    return {
        ...details,
        leaderColonyId: founderColonyId,
        members: [{ colonyId: founderColonyId, joinedAt: now }],
        createdAt: now,
    };
}

/**
 * Adds a colony that is in no alliance (the caller checks). Only the leader admits a colony, by
 * approving its request (see approveRequest).
 *
 * Throws `ALREADY_IN_ALLIANCE` for a member, and `ALLIANCE_FULL` once the alliance has the pack's
 * `allianceSize` members, if set.
 */
export function joinAlliance(
    pack: ContentPack,
    alliance: Alliance,
    colonyId: string,
    now: Date
): Alliance {
    if (isMember(alliance, colonyId)) {
        throw AllianceErrors.ALREADY_IN_ALLIANCE();
    }

    const maxMembers = pack.colony.allianceSize;
    if (maxMembers !== undefined && alliance.members.length >= maxMembers) {
        throw AllianceErrors.ALLIANCE_FULL(`at most ${maxMembers} members`);
    }

    return { ...alliance, members: [...alliance.members, { colonyId, joinedAt: now }] };
}

/**
 * The leader admits the colony behind `request` (null when it has none).
 *
 * Throws `NOT_LEADER` when `byColonyId` doesn't lead the alliance, `UNKNOWN_REQUEST` when the
 * request is missing or for another alliance, and what joinAlliance throws.
 */
export function approveRequest(
    pack: ContentPack,
    alliance: Alliance,
    byColonyId: string,
    request: JoinRequest | null,
    now: Date
): Alliance {
    requireRequestTo(alliance, byColonyId, request);

    return joinAlliance(pack, alliance, request!.colonyId, now);
}

/**
 * Checks that `byColonyId` leads the alliance and that `request` asks to join it.
 *
 * Throws `NOT_LEADER` and `UNKNOWN_REQUEST` as approveRequest does.
 */
export function requireRequestTo(
    alliance: Alliance,
    byColonyId: string,
    request: JoinRequest | null
): void {
    if (alliance.leaderColonyId !== byColonyId) {
        throw AllianceErrors.NOT_LEADER();
    }
    if (request === null || request.allianceId !== alliance.id) {
        throw AllianceErrors.UNKNOWN_REQUEST("no request from that colony to this alliance");
    }
}

/**
 * Removes a member. A leaving leader hands over to the longest-standing member left; the last
 * member leaving disbands the alliance (null).
 *
 * Throws `NOT_IN_ALLIANCE` for a colony that is not a member.
 */
export function leaveAlliance(alliance: Alliance, colonyId: string): Alliance | null {
    if (!isMember(alliance, colonyId)) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }

    const members = alliance.members.filter((member) => member.colonyId !== colonyId);
    if (members.length === 0) {
        return null;
    }

    const leaderColonyId =
        alliance.leaderColonyId === colonyId ? members[0].colonyId : alliance.leaderColonyId;

    return { ...alliance, members, leaderColonyId };
}

/**
 * The leader removes another member.
 *
 * Throws `NOT_LEADER` when `byColonyId` doesn't lead the alliance, and `UNKNOWN_MEMBER` for the
 * leader itself or a colony that is not a member.
 */
export function kickMember(alliance: Alliance, byColonyId: string, colonyId: string): Alliance {
    if (alliance.leaderColonyId !== byColonyId) {
        throw AllianceErrors.NOT_LEADER();
    }
    if (colonyId === byColonyId || !isMember(alliance, colonyId)) {
        throw AllianceErrors.UNKNOWN_MEMBER("not a member the leader can kick");
    }

    // The kicked colony is a member and not the last one (the leader stays), so this is never null.
    return leaveAlliance(alliance, colonyId)!;
}

function isMember(alliance: Alliance, colonyId: string): boolean {
    return alliance.members.some((member) => member.colonyId === colonyId);
}
