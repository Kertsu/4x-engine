import type { ContentPack, RankedBase } from "@4x-engine/core";

import { toProfileView, type ProfileView } from "../profile/profile-view.js";

export type BasePowerEntryView = {
    /** 1 for the base with the most power in its home world. */
    rank: number;
    baseId: string;
    /** As the base's last save stored it. */
    power: number;
    profile: ProfileView;
};

/** A page of a world's leaderboard of power. */
export type PowerLeaderboardView<Entry> = {
    entries: Array<Entry>;
    /** The cursor of the next page, or null on the last one; see toLeaderboardPage. */
    next: string | null;
    /** The caller's own entry, wherever it ranks. */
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
