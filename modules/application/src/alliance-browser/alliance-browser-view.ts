import type {
    AllianceBrowserCursor,
    AllianceListing,
    JoinPolicy,
    JoinRequirements,
} from "@4x-engine/core";

import type { ProfileView } from "../profile/profile-view.js";

/** An alliance in the browser. Its members are only counted; the alliance itself lists them. */
export type AllianceBrowserEntryView = {
    id: string;
    name: string;
    /** Null when the alliance has no tag. */
    tag: string | null;
    description: string;
    /** Who may join it without an invite; closed ones are listed too. */
    joinPolicy: JoinPolicy;
    /** What a base needs to join it or to ask, without an invite. */
    requirements: JoinRequirements;
    memberCount: number;
    /** The most members it may have; null for no limit. */
    allianceSize: number | null;
    full: boolean;
    /** The sum of its members' power, the same number as in the alliance itself. */
    power: number;
    /** The VIP level isn't shown here, also in a pack that makes it public. */
    leader: { baseId: string; profile: Omit<ProfileView, "vipLevel"> };
    createdAt: string;
};

/** A cursor with the search of its page, which the next page has to repeat; null for none. */
export type AllianceBrowserPageCursor = AllianceBrowserCursor & { search: string | null };

export type AllianceBrowserPage = {
    alliances: Array<AllianceBrowserEntryView>;
    next: AllianceBrowserPageCursor | null;
};

export function toAllianceBrowserEntryView(
    listing: AllianceListing,
    allianceSize: number | null,
    leaderProfile: ProfileView
): AllianceBrowserEntryView {
    const { vipLevel: _, ...profile } = leaderProfile;

    return {
        id: listing.id,
        name: listing.name,
        tag: listing.tag,
        description: listing.description,
        joinPolicy: listing.joinPolicy,
        requirements: listing.requirements,
        memberCount: listing.memberCount,
        allianceSize,
        full: allianceSize !== null && listing.memberCount >= allianceSize,
        power: Number(listing.power),
        leader: { baseId: listing.leaderBaseId, profile },
        createdAt: listing.createdAt.toISOString(),
    };
}
