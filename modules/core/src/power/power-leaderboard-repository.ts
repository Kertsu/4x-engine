import type { Alliance } from "../alliance/alliance.js";
import type { ProfileParts } from "../base/base-repository.js";
import type { RankingPlace } from "../shared/ranking-place.js";

/**
 * A place in a ranking by power, whose points are the power as a decimal, such as "10.3": text,
 * because the order needs every digit. The `reachedAt` of a base is its `powerAsOf`: every save
 * moves it, also one that leaves the power as it is. It is null for a base not saved since power
 * exists, which comes last among its equals. That of an alliance is when it was founded.
 */
export type PowerPlace = RankingPlace<string>;

export type RankedBase = PowerPlace & {
    rank: number;
    base: ProfileParts;
    /** Null in no alliance or in one without a tag. */
    allianceTag: string | null;
};

/** An alliance whose power is the sum of its current members'. */
export type RankedAlliance = PowerPlace &
    Pick<Alliance, "name" | "tag"> & { rank: number; memberCount: number };

export type PowerRankingQuery = {
    worldId: string;
    /** Starts after this place. */
    after?: PowerPlace;
    limit: number;
    /** Whose own entry to add, wherever it ranks. */
    ownId: string | null;
};

export type PowerRankingPage<Entry> = {
    entries: Array<Entry>;
    /** The entry of `ownId`, from the same ranking as the page; null without one. */
    own: Entry | null;
};

/** Ranks by the power that bases have stored. Takes no locks, and settles nothing. */
export type PowerLeaderboardRepository = {
    /** Every base whose home is the world, wherever it stands and whoever's it is. */
    bases(query: PowerRankingQuery): Promise<PowerRankingPage<RankedBase>>;
    /** Every alliance of the world, with the power its members have stored. */
    alliances(query: PowerRankingQuery): Promise<PowerRankingPage<RankedAlliance>>;
};
