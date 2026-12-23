import type { AllianceBrowserCursor, AllianceListing } from "@4x-engine/core";

import type { ProfileView } from "../profile/profile-view.js";

/** An alliance in the browser. Its members are only counted; the alliance itself lists them. */
export type AllianceBrowserEntryView = {
    id: string;
    name: string;
    /** Null when the alliance has no tag. */
    tag: string | null;
    description: string;
    memberCount: number;
    /** The most members it may have; null for no limit. */
    allianceSize: number | null;
    full: boolean;
    leader: { baseId: string; profile: ProfileView };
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
    return {
        id: listing.id,
        name: listing.name,
        tag: listing.tag,
        description: listing.description,
        memberCount: listing.memberCount,
        allianceSize,
        full: allianceSize !== null && listing.memberCount >= allianceSize,
        leader: { baseId: listing.leaderBaseId, profile: leaderProfile },
        createdAt: listing.createdAt.toISOString(),
    };
}
