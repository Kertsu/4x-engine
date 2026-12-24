import type { AllianceBrowserCursor, AllianceListing } from "./alliance-browser.js";

export type AllianceBrowserQuery = {
    worldId: string;
    /** Part of a name or tag, ignoring case, with no wildcards; null for every alliance. */
    search: string | null;
    /** The members that make an alliance full; null when none ever is. */
    allianceSize: number | null;
    after?: AllianceBrowserCursor;
    limit: number;
};

/** Reads alliances for players who look for one to join. Takes no locks. */
export type AllianceBrowserRepository = {
    /**
     * The world's alliances after the cursor: one whose tag is the search first, then most power,
     * then those with room before full ones, then most members, newest and lowest id. After a
     * cursor without power, the order is the same without it.
     */
    list(query: AllianceBrowserQuery): Promise<Array<AllianceListing>>;
};
