import type { Alliance, AllianceRewardPayout, JoinRequest } from "@4x-engine/core";

import type { ProfileView } from "../profile/profile-view.js";

/** `rankId` is null for the leader and when the pack has no ranks. */
export type AllianceMemberView = {
    colonyId: string;
    joinedAt: string;
    rankId: string | null;
    titleId: string | null;
    profile: ProfileView;
};

/** An alliance as a client sees it; members in join order. */
export type AllianceView = {
    id: string;
    name: string;
    /** Null when the alliance has no tag, e.g. one founded before the pack enabled tags. */
    tag: string | null;
    description: string;
    leaderColonyId: string;
    members: Array<AllianceMemberView>;
    createdAt: string;
};

export type JoinRequestView = { colonyId: string; allianceId: string; requestedAt: string };

/** The caller's colony's alliance, or null, and its pending request to join one, or null. */
export type MembershipView = { alliance: AllianceView | null; request: JoinRequestView | null };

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

export function toAllianceView(
    alliance: Alliance,
    profiles: ReadonlyMap<string, ProfileView>
): AllianceView {
    return {
        id: alliance.id,
        name: alliance.name,
        tag: alliance.tag,
        description: alliance.description,
        leaderColonyId: alliance.leaderColonyId,
        members: alliance.members.map((member) => {
            const profile = profiles.get(member.colonyId);
            if (!profile) {
                throw new Error(`Missing colony ${member.colonyId} for alliance roster`);
            }
            return { ...member, joinedAt: member.joinedAt.toISOString(), profile };
        }),
        createdAt: alliance.createdAt.toISOString(),
    };
}
