import type { Alliance, AllianceRewardPayout, JoinRequest } from "@4x-engine/core";

/** `rankId` is null for the leader and when the pack has no ranks. */
export type AllianceMemberView = {
    colonyId: string;
    joinedAt: string;
    rankId: string | null;
    titleId: string | null;
};

/** An alliance as a client sees it; members in join order. */
export type AllianceView = {
    id: string;
    name: string;
    description: string;
    leaderColonyId: string;
    members: AllianceMemberView[];
    createdAt: string;
};

export type JoinRequestView = { colonyId: string; allianceId: string; requestedAt: string };

/** The caller's colony's alliance, or null, and its pending request to join one, or null. */
export type MembershipView = { alliance: AllianceView | null; request: JoinRequestView | null };

/** The requests to join an alliance, oldest first. */
export type JoinRequestsView = { requests: JoinRequestView[] };

export type AllianceRewardsView = {
    rewards: (Omit<AllianceRewardPayout, "earnedAt" | "expiresAt"> & {
        earnedAt: string;
        expiresAt: string;
    })[];
    next: string | null;
};

export function toAllianceRewardsView(
    payouts: AllianceRewardPayout[],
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

export function toAllianceView(alliance: Alliance): AllianceView {
    return {
        id: alliance.id,
        name: alliance.name,
        description: alliance.description,
        leaderColonyId: alliance.leaderColonyId,
        members: alliance.members.map((member) => ({
            ...member,
            joinedAt: member.joinedAt.toISOString(),
        })),
        createdAt: alliance.createdAt.toISOString(),
    };
}
