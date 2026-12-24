import type { AlliancePermission, ContentPack } from "../content/content-pack.js";
import { isProfileTextAllowed } from "../profile/base-profile.js";
import { addSeconds, latestDate } from "../shared/time.js";
import { AllianceErrors } from "./alliance-errors.js";

/** The longest description an alliance may have, in characters. */
export const MAX_ALLIANCE_DESCRIPTION_LENGTH = 500;

/**
 * Who may join an alliance without an invite: any base of its world at once (`open`), one whose
 * request a member approves (`request`, as a new alliance starts), or none (`closed`).
 */
export const JOIN_POLICIES = ["open", "request", "closed"] as const;

export type JoinPolicy = (typeof JOIN_POLICIES)[number];

/**
 * What a base must have to join an open alliance, or to ask to join one. A member's approval and an
 * invite don't look at it.
 */
export type JoinRequirements = {
    /** The least power, a whole number from 0; null for none, as a new alliance starts. */
    minPower: number | null;
};

/**
 * `rankId` is one of the pack's allianceRanks, or null for the leader and when the pack has none.
 * `titleId` is one of its allianceTitles, or null. Neither is part of the membership history.
 */
export type AllianceMember = {
    baseId: string;
    joinedAt: Date;
    rankId: string | null;
    titleId: string | null;
};

/**
 * A group of bases that don't fight each other. A base is in at most one alliance. Members
 * are in join order; the leader is one of them, above every rank, and can do everything.
 */
export type Alliance = {
    id: string;
    name: string;
    /** Its founder's home world, for good: only bases of that world join it. */
    worldId: string;
    /** Shown with member names (see allianceTag); null when the alliance has none, e.g. one founded before the pack enabled tags. */
    tag: string | null;
    /** When a member last changed the name or tag, for the pack's change cooldown; null if never. */
    identityChangedAt: Date | null;
    /** Set by the leader; empty at first. */
    description: string;
    leaderBaseId: string;
    joinPolicy: JoinPolicy;
    requirements: JoinRequirements;
    members: Array<AllianceMember>;
    createdAt: Date;
};

/**
 * One stint of a base in an alliance; `leftAt` is null while it lasts. Kept after it ends, so a
 * replay can ask who was allied at any moment it covers.
 */
export type Membership = {
    baseId: string;
    allianceId: string;
    joinedAt: Date;
    leftAt: Date | null;
};

/**
 * A base's ask to join an alliance, waiting for its leader. A base has at most one; it goes
 * when approved, rejected or cancelled, when the base joins or founds any alliance, and when the
 * alliance closes (see JoinPolicy) or disbands.
 */
export type JoinRequest = { baseId: string; allianceId: string; requestedAt: Date };

/**
 * Whether two bases are on the same side at `at`: then an arrival of one doesn't fight the
 * other, at a node or at its base.
 */
export type Allied = (baseId: string, otherBaseId: string, at: Date) => boolean;

/**
 * How a base came into an alliance that it didn't found: a member approved its request, it joined
 * one that is `open`, or it accepted an invite.
 */
export type JoinedBy = "request" | "open" | "invite";

/** No alliances: a base is only on its own side. */
export const sameBase: Allied = (baseId, otherBaseId) => baseId === otherBaseId;

/**
 * The base's alliance at `at`. A stint covers `(joinedAt, leftAt]`: a change made at `now` takes
 * effect just after it, because a read at `now` may already have replayed an arrival at `now`.
 */
export function allianceAt(history: Array<Membership>, baseId: string, at: Date): string | null {
    const stint = history.find(
        (membership) =>
            membership.baseId === baseId &&
            membership.joinedAt < at &&
            (membership.leftAt === null || at <= membership.leftAt)
    );

    return stint?.allianceId ?? null;
}

/**
 * One base, or two in the same alliance at `at`, from `history` (every stint of both).
 * Membership changes are dated when they are made, or later (see membershipChangeTime), and never
 * rewrite the past, so every reader gets the same answer for any moment it replays.
 */
export function alliedBy(history: Array<Membership>): Allied {
    return (baseId, otherBaseId, at) => {
        if (baseId === otherBaseId) {
            return true;
        }

        const alliance = allianceAt(history, baseId, at);

        return alliance !== null && alliance === allianceAt(history, otherBaseId, at);
    };
}

/**
 * When a membership change made at `now` takes effect: not before any of `lastChanges`, when the
 * changing bases joined (for a departure) or left (for a join), nor before the moment that one of
 * `replayingIds` has been saved up to (`settledTo`), the bases that work out a rally or a fight
 * with it. A server whose clock is ahead may have dated either past this one's clock. A change
 * dated before the last one would put a base in two alliances at once, or out of one before it
 * joined; one dated before a saved fight would give the bases that aren't saved yet another result.
 */
export function membershipChangeTime(
    now: Date,
    lastChanges: ReadonlyArray<Date>,
    settledTo: ReadonlyMap<string, Date>,
    replayingIds: ReadonlyArray<string>
): Date {
    return latestDate(
        now,
        ...lastChanges,
        ...replayingIds.map((baseId) => settledTo.get(baseId) ?? now)
    );
}

/**
 * When the base may next found, ask to join or join an alliance: the pack's
 * `allianceCooldownSeconds` after its latest stint in `history` ended. Null when there is no wait:
 * no cooldown set, or no ended stint.
 */
export function cooldownEndsAt(
    pack: ContentPack,
    history: Array<Membership>,
    baseId: string
): Date | null {
    const seconds = pack.base.allianceCooldownSeconds;
    const lastLeftAt = Math.max(
        ...history.flatMap((membership) =>
            membership.baseId === baseId && membership.leftAt ? [membership.leftAt.getTime()] : []
        )
    );

    return seconds === undefined || lastLeftAt === -Infinity
        ? null
        : addSeconds(new Date(lastLeftAt), seconds);
}

/**
 * Throws `ALLIANCE_COOLDOWN` while `now` is before cooldownEndsAt; from that moment on the base
 * is free.
 */
export function requireCooldownOver(
    pack: ContentPack,
    history: Array<Membership>,
    baseId: string,
    now: Date
): void {
    const endsAt = cooldownEndsAt(pack, history, baseId);
    if (endsAt && now < endsAt) {
        throw AllianceErrors.ALLIANCE_COOLDOWN(`until ${endsAt.toISOString()}`);
    }
}

/**
 * The cut for pruning stints: those that ended before it can't matter again. Replays only ask who
 * was allied at retained node arrivals and unsaved attacks, and an arrival on the list, such as a
 * rally's launch, asks it for its own time, however late it is processed. A cooldown only reads
 * stints that ended within it (from `now` minus `allianceCooldownSeconds`). A freeze asks who was
 * in a ranked alliance at a window's end, so no stint goes that ended after `frozenThrough` (null:
 * before any freeze, so none goes). The cut is the earliest of those and `horizon`.
 */
export function membershipPruneBefore(
    pack: ContentPack,
    now: Date,
    limits: {
        horizon: Date;
        earliestNodeArrival: Date | null;
        earliestPendingAttack: Date | null;
        earliestWaitingArrival: Date | null;
        frozenThrough: Date | null;
    }
): Date {
    const cooldownStart = addSeconds(now, -(pack.base.allianceCooldownSeconds ?? 0));
    const stillAsked = [
        limits.horizon,
        limits.earliestNodeArrival,
        limits.earliestPendingAttack,
        limits.earliestWaitingArrival,
        limits.frozenThrough ?? new Date(0),
        cooldownStart,
    ];

    return new Date(Math.min(...stillAsked.flatMap((date) => (date ? [date.getTime()] : []))));
}

/**
 * The alliance name `name` asks for, trimmed. Names are unique per world, compared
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
 * length counts code points. Tags are unique per world, compared case-insensitively; the store
 * enforces that. Without `allianceTag` in the pack, alliances have no tag (null).
 *
 * Throws `INVALID_TAG` for a missing tag when the pack has tags, a tag when it has none, other
 * characters or a length outside the limits, and `TAG_NOT_ALLOWED` for one the pack's
 * `bannedNamePatterns` match.
 */
export function allianceTag(pack: ContentPack, tag: string | undefined): string | null {
    const rules = pack.base.allianceTag;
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
 * A new alliance with its founder as the only member and leader, in the founder's home world.
 *
 * Throws what allianceName and allianceTag throw.
 */
export function createAlliance(
    pack: ContentPack,
    details: { id: string; name: string; worldId: string; tag?: string },
    founderBaseId: string,
    now: Date
): Alliance {
    return {
        id: details.id,
        name: allianceName(pack, details.name),
        worldId: details.worldId,
        tag: allianceTag(pack, details.tag),
        identityChangedAt: null,
        description: "",
        leaderBaseId: founderBaseId,
        joinPolicy: "request",
        requirements: { minPower: null },
        members: [{ baseId: founderBaseId, joinedAt: now, rankId: null, titleId: null }],
        createdAt: now,
    };
}

/**
 * Adds a base that is in no alliance (the caller checks) at the rank `rankId`, with no title. It is
 * the lowest rank unless given, or when the pack no longer lists it.
 *
 * Throws `ALREADY_IN_ALLIANCE` for a member, `ALLIANCE_FULL` once the alliance has the pack's
 * `allianceSize` members, if set, and `RANK_FULL` when that rank is at its cap.
 */
export function joinAlliance(
    pack: ContentPack,
    alliance: Alliance,
    baseId: string,
    now: Date,
    rankId: string | null = null
): Alliance {
    if (isMember(alliance, baseId)) {
        throw AllianceErrors.ALREADY_IN_ALLIANCE();
    }

    const maxMembers = pack.base.allianceSize;
    if (maxMembers !== undefined && alliance.members.length >= maxMembers) {
        throw AllianceErrors.ALLIANCE_FULL(`at most ${maxMembers} members`);
    }

    const ranks = pack.base.allianceRanks;
    const landing = ranks.find((rank) => rank.id === rankId) ?? ranks[0];
    const landingId = landing?.id ?? null;
    requireRankRoom(pack, alliance, landingId);

    return {
        ...alliance,
        members: [...alliance.members, { baseId, joinedAt: now, rankId: landingId, titleId: null }],
    };
}

/**
 * Checks that `byBaseId` may approve and reject requests, and that `request` asks to join.
 *
 * Throws `NOT_PERMITTED` when it may not, and `UNKNOWN_REQUEST` when the request is missing (null)
 * or for another alliance.
 */
export function requireRequestTo(
    pack: ContentPack,
    alliance: Alliance,
    byBaseId: string,
    request: JoinRequest | null
): void {
    requirePermission(pack, alliance, byBaseId, "approveRequests");
    if (request === null || request.allianceId !== alliance.id) {
        throw AllianceErrors.UNKNOWN_REQUEST("no request from that base to this alliance");
    }
}

/**
 * Removes a member, freeing its rank and title. A leaving leader hands over to the highest-ranked
 * member left, the longest-standing of them on a tie, who leaves its rank and title for the lead.
 * The last member leaving disbands the alliance (null).
 *
 * Throws `NOT_IN_ALLIANCE` for a base that is not a member.
 */
export function leaveAlliance(
    pack: ContentPack,
    alliance: Alliance,
    baseId: string
): Alliance | null {
    if (!isMember(alliance, baseId)) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }

    const left = {
        ...alliance,
        members: alliance.members.filter((member) => member.baseId !== baseId),
    };
    if (left.members.length === 0) {
        return null;
    }
    if (alliance.leaderBaseId !== baseId) {
        return left;
    }

    // Members are in join order, so the first of the highest rank has stood longest.
    const successor = left.members.reduce((best, member) =>
        rankIndex(pack, left, member) > rankIndex(pack, left, best) ? member : best
    );

    return {
        ...left,
        leaderBaseId: successor.baseId,
        members: left.members.map((member) =>
            member === successor ? { ...member, rankId: null, titleId: null } : member
        ),
    };
}

/**
 * A member with `kick` removes a member of a lower rank; the leader can remove anyone else.
 *
 * Throws `NOT_PERMITTED` when `byBaseId` may not kick or the member isn't ranked below it, and
 * `UNKNOWN_MEMBER` for `byBaseId` itself or a base that is not a member.
 */
export function kickMember(
    pack: ContentPack,
    alliance: Alliance,
    byBaseId: string,
    baseId: string
): Alliance {
    requirePermission(pack, alliance, byBaseId, "kick");
    const target = getOtherMember(alliance, byBaseId, baseId);
    const byRank = rankIndex(pack, alliance, getMember(alliance, byBaseId));
    if (rankIndex(pack, alliance, target) >= byRank) {
        throw AllianceErrors.NOT_PERMITTED("can only kick a lower rank");
    }

    // The kicked base is ranked below the kicker, so it is not the leader and not the last one.
    return leaveAlliance(pack, alliance, baseId)!;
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
    byBaseId: string,
    baseId: string,
    rankId: string
): Alliance {
    requireLeader(alliance, byBaseId);
    const target = getOtherMember(alliance, byBaseId, baseId);
    if (!pack.base.allianceRanks.some((rank) => rank.id === rankId)) {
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
    byBaseId: string,
    baseId: string,
    titleId: string | null
): Alliance {
    requireLeader(alliance, byBaseId);
    const target = getOtherMember(alliance, byBaseId, baseId);
    if (titleId === null || target.titleId === titleId) {
        return replaceMember(alliance, { ...target, titleId });
    }

    const title = pack.base.allianceTitles.find((candidate) => candidate.id === titleId);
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
export function transferLeadership(alliance: Alliance, byBaseId: string, baseId: string): Alliance {
    requireLeader(alliance, byBaseId);
    const successor = getOtherMember(alliance, byBaseId, baseId);

    return {
        ...alliance,
        leaderBaseId: baseId,
        members: alliance.members.map((member) => {
            if (member === successor) {
                return { ...member, rankId: null, titleId: null };
            }
            return member.baseId === byBaseId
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
    byBaseId: string,
    description: string
): Alliance {
    requireLeader(alliance, byBaseId);
    if (description.length > MAX_ALLIANCE_DESCRIPTION_LENGTH) {
        throw AllianceErrors.DESCRIPTION_TOO_LONG(
            `at most ${MAX_ALLIANCE_DESCRIPTION_LENGTH} characters`
        );
    }

    return { ...alliance, description };
}

/** Throws `WRONG_WORLD` unless `worldId`, a base's home world, is the alliance's. */
export function requireSameWorld(alliance: Alliance, worldId: string): void {
    if (alliance.worldId !== worldId) {
        throw AllianceErrors.WRONG_WORLD("the alliance is in another world");
    }
}

/** Throws `ALLIANCE_CLOSED` when the alliance takes no requests to join. */
export function requireRequestsTaken({ joinPolicy }: Alliance): void {
    if (joinPolicy === "closed") {
        throw AllianceErrors.ALLIANCE_CLOSED("only invited bases join it");
    }
}

/**
 * Throws `ALLIANCE_CLOSED` when only invited bases join the alliance, and `ALLIANCE_NOT_OPEN` when
 * others have to ask first.
 */
export function requireOpen(alliance: Alliance): void {
    requireRequestsTaken(alliance);
    if (alliance.joinPolicy !== "open") {
        throw AllianceErrors.ALLIANCE_NOT_OPEN("ask to join it instead");
    }
}

/** Whether a base can fail the alliance's requirements. When none can, its power isn't needed. */
export function hasRequirements({ requirements: { minPower } }: Alliance): boolean {
    return minPower !== null && minPower > 0;
}

/** Throws `REQUIREMENTS_NOT_MET` for a base whose `power` is below the alliance's `minPower`. */
export function requireRequirementsMet(
    { requirements: { minPower } }: Alliance,
    power: number
): void {
    if (minPower !== null && power < minPower) {
        throw AllianceErrors.REQUIREMENTS_NOT_MET(`needs a power of at least ${minPower}`);
    }
}

/**
 * What a change of who may join an alliance asks for. What is left out, a single requirement too,
 * stays as it is.
 */
export type JoinSettingsChanges = {
    joinPolicy?: JoinPolicy;
    requirements?: Partial<JoinRequirements>;
};

/**
 * The leader, or a member whose rank has `editJoinSettings`, changes who may join. Returns
 * `alliance` itself when nothing changes. Members stay, and so does whoever may decide on
 * requests: opening admits nobody by itself, and for closing the caller drops the requests. New
 * requirements leave the requests that wait as they are.
 *
 * Throws `NOT_PERMITTED` for anyone else.
 */
export function changeJoinSettings(
    pack: ContentPack,
    alliance: Alliance,
    byBaseId: string,
    { joinPolicy = alliance.joinPolicy, requirements = {} }: JoinSettingsChanges
): Alliance {
    requirePermission(pack, alliance, byBaseId, "editJoinSettings");

    const { minPower = alliance.requirements.minPower } = requirements;
    if (joinPolicy === alliance.joinPolicy && minPower === alliance.requirements.minPower) {
        return alliance;
    }

    return { ...alliance, joinPolicy, requirements: { minPower } };
}

/** What a change of an alliance's identity asks for; a field left out stays as it is. */
export type AllianceIdentityChanges = { name?: string; tag?: string };

/**
 * The leader, or a member whose rank has `editIdentity`, renames the alliance or changes its tag
 * at `now`. A name equal to the current one after trimming, or a tag equal to the current one,
 * changes nothing; when nothing changes it returns `alliance` itself. A case-only change counts.
 * A change, of one field or both, starts the pack's `allianceTag.changeCooldownSeconds`; the
 * acting base pays for it (see chargeIdentityChange).
 *
 * Throws `NOT_PERMITTED` for anyone else, `IDENTITY_COOLDOWN` for a change before the cooldown
 * since the last one is over, and what allianceName and allianceTag throw.
 */
export function changeAllianceIdentity(
    pack: ContentPack,
    alliance: Alliance,
    byBaseId: string,
    changes: AllianceIdentityChanges,
    now: Date
): Alliance {
    requirePermission(pack, alliance, byBaseId, "editIdentity");
    const name = changes.name === undefined ? alliance.name : allianceName(pack, changes.name);
    // An unchanged tag stays even if the pack's rules have since changed.
    const tag =
        changes.tag === undefined || changes.tag === alliance.tag
            ? alliance.tag
            : allianceTag(pack, changes.tag);
    if (name === alliance.name && tag === alliance.tag) {
        return alliance;
    }

    const cooldown = pack.base.allianceTag?.changeCooldownSeconds;
    const endsAt =
        cooldown !== undefined && alliance.identityChangedAt
            ? addSeconds(alliance.identityChangedAt, cooldown)
            : null;
    if (endsAt && now < endsAt) {
        throw AllianceErrors.IDENTITY_COOLDOWN(`until ${endsAt.toISOString()}`);
    }

    // Only a pack with tags has a cooldown; without one, a change leaves no mark to wait out later.
    const identityChangedAt = pack.base.allianceTag ? now : alliance.identityChangedAt;

    return { ...alliance, name, tag, identityChangedAt };
}

/** Throws `NOT_PERMITTED` unless `baseId` leads the alliance. */
export function requireLeader(alliance: Alliance, baseId: string): void {
    if (alliance.leaderBaseId !== baseId) {
        throw AllianceErrors.NOT_PERMITTED("only the leader can");
    }
}

/**
 * Throws `NOT_PERMITTED` unless `baseId` leads the alliance or holds a rank granting
 * `permission`.
 */
export function requirePermission(
    pack: ContentPack,
    alliance: Alliance,
    baseId: string,
    permission: AlliancePermission
): void {
    if (alliance.leaderBaseId === baseId) {
        return;
    }

    const rankId = alliance.members.find((member) => member.baseId === baseId)?.rankId;
    const rank = pack.base.allianceRanks.find((candidate) => candidate.id === rankId);
    if (!rank?.permissions.includes(permission)) {
        throw AllianceErrors.NOT_PERMITTED(`needs ${permission}`);
    }
}

/** The members who may approve and reject requests to join: the leader, and ranks that may. */
export function approverIds(pack: ContentPack, alliance: Alliance): Array<string> {
    const approving = new Set<string | null>(
        pack.base.allianceRanks
            .filter(({ permissions }) => permissions.includes("approveRequests"))
            .map(({ id }) => id)
    );

    return alliance.members
        .filter(({ baseId, rankId }) => baseId === alliance.leaderBaseId || approving.has(rankId))
        .map(({ baseId }) => baseId);
}

/**
 * Where a member stands: the leader above every rank, then ranks by their place in the pack. A
 * rank the pack no longer lists counts as the lowest.
 */
export function rankIndex(pack: ContentPack, alliance: Alliance, member: AllianceMember): number {
    if (member.baseId === alliance.leaderBaseId) {
        return Infinity;
    }

    return Math.max(
        pack.base.allianceRanks.findIndex((rank) => rank.id === member.rankId),
        0
    );
}

function meetsMinRank(
    pack: ContentPack,
    alliance: Alliance,
    member: AllianceMember,
    titleId: string | null
): boolean {
    const minRank = pack.base.allianceTitles.find((title) => title.id === titleId)?.minRank;
    const minimum = pack.base.allianceRanks.findIndex((rank) => rank.id === minRank);

    return minRank === undefined || rankIndex(pack, alliance, member) >= minimum;
}

/** Throws `RANK_FULL` when `rankId` already has its cap of members. */
function requireRankRoom(pack: ContentPack, alliance: Alliance, rankId: string | null): void {
    const cap = pack.base.allianceRanks.find((rank) => rank.id === rankId)?.cap;
    const holders = alliance.members.filter((member) => member.rankId === rankId).length;
    if (cap !== undefined && holders >= cap) {
        throw AllianceErrors.RANK_FULL(`at most ${cap}`);
    }
}

function isMember(alliance: Alliance, baseId: string): boolean {
    return alliance.members.some((member) => member.baseId === baseId);
}

/** Throws `NOT_IN_ALLIANCE` for a base that is not a member. */
function getMember(alliance: Alliance, baseId: string): AllianceMember {
    const member = alliance.members.find((candidate) => candidate.baseId === baseId);
    if (!member) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }

    return member;
}

/** Throws `UNKNOWN_MEMBER` for `byBaseId` itself or a base that is not a member. */
function getOtherMember(alliance: Alliance, byBaseId: string, baseId: string): AllianceMember {
    const member = alliance.members.find((candidate) => candidate.baseId === baseId);
    if (!member || baseId === byBaseId) {
        throw AllianceErrors.UNKNOWN_MEMBER("not another member");
    }

    return member;
}

function replaceMember(alliance: Alliance, changed: AllianceMember): Alliance {
    return {
        ...alliance,
        members: alliance.members.map((member) =>
            member.baseId === changed.baseId ? changed : member
        ),
    };
}
