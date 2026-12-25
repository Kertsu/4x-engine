import type {
    Alliance,
    AllianceMember,
    AllianceRewardPayout,
    JoinPolicy,
    JoinRequest,
    JoinRequirements,
} from "@4x-engine/core";

import type { ProfileView } from "../profile/profile-view.js";

/** `rankId` is null for the leader and when the pack has no ranks. */
export type AllianceMemberView = {
    baseId: string;
    joinedAt: string;
    rankId: string | null;
    titleId: string | null;
    profile: ProfileView;
};

/** The same as the alliance's own members see it, and nobody else. */
export type AllyView = AllianceMemberView & {
    /**
     * How much the base may still receive through transfers today, after tax; null without a
     * limit. The dispatch decides: a build that has just finished or another shipment changes it.
     */
    intakeLeft: number | null;
};

/** An alliance as any client sees it; members in join order. */
export type AllianceView<Member extends AllianceMemberView = AllianceMemberView> = {
    id: string;
    name: string;
    /** Null when the alliance has no tag, e.g. one founded before the pack enabled tags. */
    tag: string | null;
    description: string;
    leaderBaseId: string;
    /** Who may join it without an invite. */
    joinPolicy: JoinPolicy;
    /** What a base needs to join it or to ask, without an invite. */
    requirements: JoinRequirements;
    /** The sum of its members' `profile.power`. */
    power: number;
    members: Array<Member>;
    createdAt: string;
};

/** An alliance as its members see it. */
export type OwnAllianceView = AllianceView<AllyView>;

export type JoinRequestView = { baseId: string; allianceId: string; requestedAt: string };

/** The caller's base's alliance, or null, and its pending request to join one, or null. */
export type MembershipView = { alliance: OwnAllianceView | null; request: JoinRequestView | null };

/** The requests to join an alliance, oldest first. */
export type JoinRequestsView = { requests: Array<JoinRequestView> };

export type AllianceRewardsView = {
    rewards: Array<
        Omit<AllianceRewardPayout, "earnedAt" | "expiresAt"> & {
            earnedAt: string;
            expiresAt: string;
        }
    >;
    next: string | null;
};

export function toAllianceRewardsView(
    payouts: Array<AllianceRewardPayout>,
    limit: number
): AllianceRewardsView {
    const last = payouts[limit - 1];
    return {
        rewards: payouts.slice(0, limit).map((payout) => ({
            ...payout,
            earnedAt: payout.earnedAt.toISOString(),
            expiresAt: payout.expiresAt.toISOString(),
        })),
        next:
            last && payouts.length > limit
                ? `${last.earnedAt.toISOString()}/${last.stintId}`
                : null,
    };
}

export function toJoinRequestView(request: JoinRequest): JoinRequestView {
    return { ...request, requestedAt: request.requestedAt.toISOString() };
}

/** One member as anyone sees it. */
export function toAllianceMemberView(
    member: AllianceMember,
    profile: ProfileView
): AllianceMemberView {
    return { ...member, joinedAt: member.joinedAt.toISOString(), profile };
}

/** The alliance, with each member as `toMember` shows it. */
export function toAllianceView<Member extends AllianceMemberView>(
    alliance: Alliance,
    power: number,
    toMember: (member: AllianceMember) => Member
): AllianceView<Member> {
    return {
        id: alliance.id,
        name: alliance.name,
        tag: alliance.tag,
        description: alliance.description,
        leaderBaseId: alliance.leaderBaseId,
        joinPolicy: alliance.joinPolicy,
        requirements: alliance.requirements,
        power,
        members: alliance.members.map(toMember),
        createdAt: alliance.createdAt.toISOString(),
    };
}
