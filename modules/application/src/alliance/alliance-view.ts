import type { Alliance } from "@4x-engine/core";

export type AllianceMemberView = { colonyId: string; joinedAt: string };

/** An alliance as a client sees it; members in join order. */
export type AllianceView = {
    id: string;
    name: string;
    leaderColonyId: string;
    members: AllianceMemberView[];
    createdAt: string;
};

/** The caller's colony's alliance, or null. */
export type MembershipView = { alliance: AllianceView | null };

export function toAllianceView(alliance: Alliance): AllianceView {
    return {
        id: alliance.id,
        name: alliance.name,
        leaderColonyId: alliance.leaderColonyId,
        members: alliance.members.map((member) => ({
            colonyId: member.colonyId,
            joinedAt: member.joinedAt.toISOString(),
        })),
        createdAt: alliance.createdAt.toISOString(),
    };
}
