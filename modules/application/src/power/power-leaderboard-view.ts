import type { ContentPack, RankedAlliance, RankedBase } from "@4x-engine/core";

import { toProfileView, type ProfileView } from "../profile/profile-view.js";

export type BasePowerEntryView = {
    /** 1 for the base with the most power in its home world. */
    rank: number;
    baseId: string;
    /** As the base's last save stored it. */
    power: number;
    profile: ProfileView;
};

export type AlliancePowerEntryView = {
    rank: number;
    allianceId: string;
    name: string;
    /** Null when the alliance has no tag. */
    tag: string | null;
    /** The sum of its members' power, the same number as in the alliance itself. */
    power: number;
    memberCount: number;
};

/** A page of a world's leaderboard of power. */
export type PowerLeaderboardView<Entry> = {
    entries: Array<Entry>;
    /** The cursor of the next page, or null on the last one; see toLeaderboardPage. */
    next: string | null;
    /** The entry of the caller's base, or of its alliance, wherever it ranks; null without one. */
    me: Entry | null;
};

export function toBasePowerEntryView(
    pack: ContentPack,
    { rank, base, allianceTag }: RankedBase
): BasePowerEntryView {
    return {
        rank,
        baseId: base.id,
        power: base.power,
        profile: toProfileView(pack, base, allianceTag),
    };
}

export function toAlliancePowerEntryView({
    rank,
    id,
    name,
    tag,
    points,
    memberCount,
}: RankedAlliance): AlliancePowerEntryView {
    return { rank, allianceId: id, name, tag, power: Number(points), memberCount };
}
