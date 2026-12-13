import type { AlliancePermission, ContentPack } from "../content/content-pack.js";
import { isProfileTextAllowed } from "../profile/colony-profile.js";
import { addSeconds } from "../shared/time.js";
import { AllianceErrors } from "./alliance-errors.js";

/** The longest description an alliance may have, in characters. */
export const MAX_ALLIANCE_DESCRIPTION_LENGTH = 500;

/**
 * `rankId` is one of the pack's allianceRanks, or null for the leader and when the pack has none.
 * `titleId` is one of its allianceTitles, or null. Neither is part of the membership history.
 */
export type AllianceMember = {
    colonyId: string;
    joinedAt: Date;
    rankId: string | null;
    titleId: string | null;
};

/**
 * A group of colonies that don't fight each other. A colony is in at most one alliance. Members
 * are in join order; the leader is one of them, above every rank, and can do everything.
 */
export type Alliance = {
    id: string;
    name: string;
    /** The group its founder was in, or null: only colonies in that group (or none) join it. */
    groupId: string | null;
    /** Shown with member names (see allianceTag); null when the alliance has none, e.g. one founded before the pack enabled tags. */
    tag: string | null;
    /** When a member last changed the name or tag, for the pack's change cooldown; null if never. */
    identityChangedAt: Date | null;
    /** Set by the leader; empty at first. */
    description: string;
    leaderColonyId: string;
    members: Array<AllianceMember>;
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
export function allianceAt(history: Array<Membership>, colonyId: string, at: Date): string | null {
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
export function alliedBy(history: Array<Membership>): Allied {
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
    history: Array<Membership>,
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
    history: Array<Membership>,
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
 * was allied at retained node arrivals, rally launches, unsaved attacks and scout landings. A
 * cooldown only reads stints that ended within it (from `now` minus `allianceCooldownSeconds`).
 * The cut is the earliest of those and `horizon`.
 */
export function membershipPruneBefore(
    pack: ContentPack,
    now: Date,
    limits: {
        horizon: Date;
        earliestNodeArrival: Date | null;
        earliestPendingAttack: Date | null;
        earliestRallyLaunch: Date | null;
        earliestUnsettledScout: Date | null;
    }
): Date {
    const cooldownStart = addSeconds(now, -(pack.colony.allianceCooldownSeconds ?? 0));
    const stillAsked = [
        limits.horizon,
        limits.earliestNodeArrival,
        limits.earliestPendingAttack,
        limits.earliestRallyLaunch,
        limits.earliestUnsettledScout,
        cooldownStart,
    ];

    return new Date(Math.min(...stillAsked.flatMap((date) => (date ? [date.getTime()] : []))));
}

/**
 * The alliance name `name` asks for, trimmed. Names are unique per group, compared
 * case-insensitively; the store enforces that.
 *
 * Throws `INVALID_NAME` for a blank name and `NAME_NOT_ALLOWED` for one the pack's
 * `bannedNamePatterns` match.
 */
export function allianceName(pack: ContentPack, name: string): string {
    const trimmed = name.trim();
    if (trimmed === "") {
        throw AllianceErrors.INVALID_NAME("blank");
    }
    if (!isProfileTextAllowed(pack.profile, trimmed)) {
        throw AllianceErrors.NAME_NOT_ALLOWED();
    }

    return trimmed;
}

/** What a tag may contain: Unicode letters and decimal digits. */
const TAG_CHARACTERS = /^[\p{L}\p{Nd}]+$/u;

/**
 * The tag `tag` asks for, as given: the pack's `allianceTag` rules apply, case is kept, and
 * length counts code points. Tags are unique per group, compared case-insensitively; the store
 * enforces that. Without `allianceTag` in the pack, alliances have no tag (null).
 *
 * Throws `INVALID_TAG` for a missing tag when the pack has tags, a tag when it has none, other
 * characters or a length outside the limits, and `TAG_NOT_ALLOWED` for one the pack's
 * `bannedNamePatterns` match.
 */
export function allianceTag(pack: ContentPack, tag: string | undefined): string | null {
    const rules = pack.colony.allianceTag;
    if (!rules) {
        if (tag !== undefined) {
            throw AllianceErrors.INVALID_TAG("this game has no alliance tags");
        }
        return null;
    }
    if (tag === undefined) {
        throw AllianceErrors.INVALID_TAG("a tag is required");
    }

    const length = Array.from(tag).length;
    if (length < rules.minLength || length > rules.maxLength || !TAG_CHARACTERS.test(tag)) {
        throw AllianceErrors.INVALID_TAG(
            `${rules.minLength} to ${rules.maxLength} letters or digits`
        );
    }
    if (!isProfileTextAllowed(pack.profile, tag)) {
        throw AllianceErrors.TAG_NOT_ALLOWED();
    }

    return tag;
}

/**
 * A new alliance with its founder as the only member and leader, in the founder's group (null
 * when the founder is in none).
 *
 * Throws what allianceName and allianceTag throw.
 */
export function createAlliance(
    pack: ContentPack,
    details: { id: string; name: string; groupId: string | null; tag?: string },
    founderColonyId: string,
    now: Date
): Alliance {
    return {
        id: details.id,
        name: allianceName(pack, details.name),
        groupId: details.groupId,
        tag: allianceTag(pack, details.tag),
        identityChangedAt: null,
        description: "",
        leaderColonyId: founderColonyId,
        members: [{ colonyId: founderColonyId, joinedAt: now, rankId: null, titleId: null }],
        createdAt: now,
    };
}

/**
 * Adds a colony that is in no alliance (the caller checks) at the lowest rank, with no title. A
 * colony is admitted by approving its request (see approveRequest).
 *
 * Throws `ALREADY_IN_ALLIANCE` for a member, `ALLIANCE_FULL` once the alliance has the pack's
 * `allianceSize` members, if set, and `RANK_FULL` when the lowest rank is at its cap.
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

    const rankId = pack.colony.allianceRanks[0]?.id ?? null;
    requireRankRoom(pack, alliance, rankId);

    return {
        ...alliance,
        members: [...alliance.members, { colonyId, joinedAt: now, rankId, titleId: null }],
    };
}

/**
 * A member with `approveRequests` admits the colony behind `request` (null when it has none).
 *
 * Throws `NOT_PERMITTED` when `byColonyId` may not, `UNKNOWN_REQUEST` when the request is missing
 * or for another alliance, and what joinAlliance throws.
 */
export function approveRequest(
    pack: ContentPack,
    alliance: Alliance,
    byColonyId: string,
    request: JoinRequest | null,
    now: Date
): Alliance {
    requireRequestTo(pack, alliance, byColonyId, request);

    return joinAlliance(pack, alliance, request!.colonyId, now);
}

/**
 * Checks that `byColonyId` may approve and reject requests, and that `request` asks to join.
 *
 * Throws `NOT_PERMITTED` and `UNKNOWN_REQUEST` as approveRequest does.
 */
export function requireRequestTo(
    pack: ContentPack,
    alliance: Alliance,
    byColonyId: string,
    request: JoinRequest | null
): void {
    requirePermission(pack, alliance, byColonyId, "approveRequests");
    if (request === null || request.allianceId !== alliance.id) {
        throw AllianceErrors.UNKNOWN_REQUEST("no request from that colony to this alliance");
    }
}

/**
 * Removes a member, freeing its rank and title. A leaving leader hands over to the highest-ranked
 * member left, the longest-standing of them on a tie, who leaves its rank and title for the lead.
 * The last member leaving disbands the alliance (null).
 *
 * Throws `NOT_IN_ALLIANCE` for a colony that is not a member.
 */
export function leaveAlliance(
    pack: ContentPack,
    alliance: Alliance,
    colonyId: string
): Alliance | null {
    if (!isMember(alliance, colonyId)) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }

    const left = {
        ...alliance,
        members: alliance.members.filter((member) => member.colonyId !== colonyId),
    };
    if (left.members.length === 0) {
        return null;
    }
    if (alliance.leaderColonyId !== colonyId) {
        return left;
    }

    // Members are in join order, so the first of the highest rank has stood longest.
    const successor = left.members.reduce((best, member) =>
        rankIndex(pack, left, member) > rankIndex(pack, left, best) ? member : best
    );

    return {
        ...left,
        leaderColonyId: successor.colonyId,
        members: left.members.map((member) =>
            member === successor ? { ...member, rankId: null, titleId: null } : member
        ),
    };
}

/**
 * A member with `kick` removes a member of a lower rank; the leader can remove anyone else.
 *
 * Throws `NOT_PERMITTED` when `byColonyId` may not kick or the member isn't ranked below it, and
 * `UNKNOWN_MEMBER` for `byColonyId` itself or a colony that is not a member.
 */
export function kickMember(
    pack: ContentPack,
    alliance: Alliance,
    byColonyId: string,
    colonyId: string
): Alliance {
    requirePermission(pack, alliance, byColonyId, "kick");
    const target = getOtherMember(alliance, byColonyId, colonyId);
    const byRank = rankIndex(pack, alliance, getMember(alliance, byColonyId));
    if (rankIndex(pack, alliance, target) >= byRank) {
        throw AllianceErrors.NOT_PERMITTED("can only kick a lower rank");
    }

    // The kicked colony is ranked below the kicker, so it is not the leader and not the last one.
    return leaveAlliance(pack, alliance, colonyId)!;
}

/**
 * The leader moves another member to a rank. A title whose minRank the new rank is below is lost.
 *
 * Throws `NOT_PERMITTED` for anyone but the leader, `UNKNOWN_MEMBER` for the leader itself or a
 * non-member, `UNKNOWN_RANK` for a rank the pack doesn't list, and `RANK_FULL` when it is at its
 * cap.
 */
export function setMemberRank(
    pack: ContentPack,
    alliance: Alliance,
    byColonyId: string,
    colonyId: string,
    rankId: string
): Alliance {
    requireLeader(alliance, byColonyId);
    const target = getOtherMember(alliance, byColonyId, colonyId);
    if (!pack.colony.allianceRanks.some((rank) => rank.id === rankId)) {
        throw AllianceErrors.UNKNOWN_RANK();
    }
    if (target.rankId === rankId) {
        return alliance;
    }
    requireRankRoom(pack, alliance, rankId);

    const moved = { ...target, rankId };
    const titleId = meetsMinRank(pack, alliance, moved, target.titleId) ? target.titleId : null;

    return replaceMember(alliance, { ...moved, titleId });
}

/**
 * The leader gives another member a title, or takes it away with null.
 *
 * Throws `NOT_PERMITTED` for anyone but the leader, `UNKNOWN_MEMBER` for the leader itself or a
 * non-member, `UNKNOWN_TITLE` for a title the pack doesn't list, `RANK_TOO_LOW` when the member is
 * ranked below its minRank, and `TITLE_FULL` when its seats are taken.
 */
export function setMemberTitle(
    pack: ContentPack,
    alliance: Alliance,
    byColonyId: string,
    colonyId: string,
    titleId: string | null
): Alliance {
    requireLeader(alliance, byColonyId);
    const target = getOtherMember(alliance, byColonyId, colonyId);
    if (titleId === null || target.titleId === titleId) {
        return replaceMember(alliance, { ...target, titleId });
    }

    const title = pack.colony.allianceTitles.find((candidate) => candidate.id === titleId);
    if (!title) {
        throw AllianceErrors.UNKNOWN_TITLE();
    }
    if (!meetsMinRank(pack, alliance, target, titleId)) {
        throw AllianceErrors.RANK_TOO_LOW(`needs rank ${title.minRank}`);
    }
    const holders = alliance.members.filter((member) => member.titleId === titleId).length;
    if (holders >= title.seats) {
        throw AllianceErrors.TITLE_FULL(`at most ${title.seats}`);
    }

    return replaceMember(alliance, { ...target, titleId });
}

/**
 * The leader hands the lead to another member, which leaves its rank and title. The old leader
 * takes that rank, without a title.
 *
 * Throws `NOT_PERMITTED` for anyone but the leader, and `UNKNOWN_MEMBER` for the leader itself or
 * a non-member.
 */
export function transferLeadership(
    alliance: Alliance,
    byColonyId: string,
    colonyId: string
): Alliance {
    requireLeader(alliance, byColonyId);
    const successor = getOtherMember(alliance, byColonyId, colonyId);

    return {
        ...alliance,
        leaderColonyId: colonyId,
        members: alliance.members.map((member) => {
            if (member === successor) {
                return { ...member, rankId: null, titleId: null };
            }
            return member.colonyId === byColonyId
                ? { ...member, rankId: successor.rankId, titleId: null }
                : member;
        }),
    };
}

/**
 * The leader sets the alliance's description.
 *
 * Throws `NOT_PERMITTED` for anyone but the leader, and `DESCRIPTION_TOO_LONG` past
 * MAX_ALLIANCE_DESCRIPTION_LENGTH characters.
 */
export function setDescription(
    alliance: Alliance,
    byColonyId: string,
    description: string
): Alliance {
    requireLeader(alliance, byColonyId);
    if (description.length > MAX_ALLIANCE_DESCRIPTION_LENGTH) {
        throw AllianceErrors.DESCRIPTION_TOO_LONG(
            `at most ${MAX_ALLIANCE_DESCRIPTION_LENGTH} characters`
        );
    }

    return { ...alliance, description };
}

/**
 * Throws `WRONG_GROUP` unless `groupId`, a colony's current group, is the alliance's: grouped
 * colonies join alliances of their own group, ungrouped ones ungrouped alliances.
 */
export function requireSameGroup(alliance: Alliance, groupId: string | null): void {
    if (alliance.groupId !== groupId) {
        throw AllianceErrors.WRONG_GROUP("the alliance is in another group");
    }
}

/** What a change of an alliance's identity asks for; a field left out stays as it is. */
export type AllianceIdentityChanges = { name?: string; tag?: string };

/**
 * The leader, or a member whose rank has `editIdentity`, renames the alliance or changes its tag
 * at `now`. A name equal to the current one after trimming, or a tag equal to the current one,
 * changes nothing; when nothing changes it returns `alliance` itself. A case-only change counts.
 * A change, of one field or both, starts the pack's `allianceTag.changeCooldownSeconds`; the
 * acting colony pays for it (see chargeIdentityChange).
 *
 * Throws `NOT_PERMITTED` for anyone else, `IDENTITY_COOLDOWN` for a change before the cooldown
 * since the last one is over, and what allianceName and allianceTag throw.
 */
export function changeAllianceIdentity(
    pack: ContentPack,
    alliance: Alliance,
    byColonyId: string,
    changes: AllianceIdentityChanges,
    now: Date
): Alliance {
    requirePermission(pack, alliance, byColonyId, "editIdentity");
    const name = changes.name === undefined ? alliance.name : allianceName(pack, changes.name);
    // An unchanged tag stays even if the pack's rules have since changed.
    const tag =
        changes.tag === undefined || changes.tag === alliance.tag
            ? alliance.tag
            : allianceTag(pack, changes.tag);
    if (name === alliance.name && tag === alliance.tag) {
        return alliance;
    }

    const cooldown = pack.colony.allianceTag?.changeCooldownSeconds;
    const endsAt =
        cooldown !== undefined && alliance.identityChangedAt
            ? addSeconds(alliance.identityChangedAt, cooldown)
            : null;
    if (endsAt && now < endsAt) {
        throw AllianceErrors.IDENTITY_COOLDOWN(`until ${endsAt.toISOString()}`);
    }

    // Only a pack with tags has a cooldown; without one, a change leaves no mark to wait out later.
    const identityChangedAt = pack.colony.allianceTag ? now : alliance.identityChangedAt;

    return { ...alliance, name, tag, identityChangedAt };
}

/** Throws `NOT_PERMITTED` unless `colonyId` leads the alliance. */
export function requireLeader(alliance: Alliance, colonyId: string): void {
    if (alliance.leaderColonyId !== colonyId) {
        throw AllianceErrors.NOT_PERMITTED("only the leader can");
    }
}

/**
 * Throws `NOT_PERMITTED` unless `colonyId` leads the alliance or holds a rank granting
 * `permission`.
 */
export function requirePermission(
    pack: ContentPack,
    alliance: Alliance,
    colonyId: string,
    permission: AlliancePermission
): void {
    if (alliance.leaderColonyId === colonyId) {
        return;
    }

    const rankId = alliance.members.find((member) => member.colonyId === colonyId)?.rankId;
    const rank = pack.colony.allianceRanks.find((candidate) => candidate.id === rankId);
    if (!rank?.permissions.includes(permission)) {
        throw AllianceErrors.NOT_PERMITTED(`needs ${permission}`);
    }
}

/**
 * Where a member stands: the leader above every rank, then ranks by their place in the pack. A
 * rank the pack no longer lists counts as the lowest.
 */
function rankIndex(pack: ContentPack, alliance: Alliance, member: AllianceMember): number {
    if (member.colonyId === alliance.leaderColonyId) {
        return Infinity;
    }

    return Math.max(
        pack.colony.allianceRanks.findIndex((rank) => rank.id === member.rankId),
        0
    );
}

function meetsMinRank(
    pack: ContentPack,
    alliance: Alliance,
    member: AllianceMember,
    titleId: string | null
): boolean {
    const minRank = pack.colony.allianceTitles.find((title) => title.id === titleId)?.minRank;
    const minimum = pack.colony.allianceRanks.findIndex((rank) => rank.id === minRank);

    return minRank === undefined || rankIndex(pack, alliance, member) >= minimum;
}

/** Throws `RANK_FULL` when `rankId` already has its cap of members. */
function requireRankRoom(pack: ContentPack, alliance: Alliance, rankId: string | null): void {
    const cap = pack.colony.allianceRanks.find((rank) => rank.id === rankId)?.cap;
    const holders = alliance.members.filter((member) => member.rankId === rankId).length;
    if (cap !== undefined && holders >= cap) {
        throw AllianceErrors.RANK_FULL(`at most ${cap}`);
    }
}

function isMember(alliance: Alliance, colonyId: string): boolean {
    return alliance.members.some((member) => member.colonyId === colonyId);
}

/** Throws `NOT_IN_ALLIANCE` for a colony that is not a member. */
function getMember(alliance: Alliance, colonyId: string): AllianceMember {
    const member = alliance.members.find((candidate) => candidate.colonyId === colonyId);
    if (!member) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }

    return member;
}

/** Throws `UNKNOWN_MEMBER` for `byColonyId` itself or a colony that is not a member. */
function getOtherMember(alliance: Alliance, byColonyId: string, colonyId: string): AllianceMember {
    const member = alliance.members.find((candidate) => candidate.colonyId === colonyId);
    if (!member || colonyId === byColonyId) {
        throw AllianceErrors.UNKNOWN_MEMBER("not another member");
    }

    return member;
}

function replaceMember(alliance: Alliance, changed: AllianceMember): Alliance {
    return {
        ...alliance,
        members: alliance.members.map((member) =>
            member.colonyId === changed.colonyId ? changed : member
        ),
    };
}
