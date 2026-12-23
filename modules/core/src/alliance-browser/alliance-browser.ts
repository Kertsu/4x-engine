import type { Alliance } from "../alliance/alliance.js";
import { AllianceBrowserErrors } from "./alliance-browser-errors.js";

/** The longest search, in characters, without the spaces around it. */
export const MAX_ALLIANCE_SEARCH_LENGTH = 50;

/** An alliance as the browser lists it, with how many members it has now. */
export type AllianceListing = Pick<
    Alliance,
    "id" | "name" | "tag" | "description" | "leaderBaseId" | "createdAt"
> & {
    memberCount: number;
    /** Whether its tag is exactly the search, ignoring case; such alliances come first. */
    tagMatch: boolean;
};

/**
 * Where a page of the browser ends. It holds everything the order needs, so the next page goes on
 * from there also when that alliance has changed or is gone.
 */
export type AllianceBrowserCursor = Pick<
    AllianceListing,
    "tagMatch" | "memberCount" | "createdAt" | "id"
>;

/**
 * The search `query` asks for, trimmed; null for none, which lists every alliance.
 *
 * Throws `INVALID_QUERY` for more than 50 characters after trimming, or for a NUL.
 */
export function allianceSearch(query: string | undefined): string | null {
    const search = (query ?? "").trim();
    if (Array.from(search).length > MAX_ALLIANCE_SEARCH_LENGTH) {
        throw AllianceBrowserErrors.INVALID_QUERY(
            `at most ${MAX_ALLIANCE_SEARCH_LENGTH} characters`
        );
    }
    if (search.includes("\0")) {
        throw AllianceBrowserErrors.INVALID_QUERY("holds a character no name can have");
    }

    return search === "" ? null : search;
}

/**
 * Throws `INVALID_QUERY` when a cursor's page was one of another search: its place in that order
 * means nothing in this one.
 */
export function requireCursorOf(search: string | null, cursorSearch: string | null): void {
    if (cursorSearch !== search) {
        throw AllianceBrowserErrors.INVALID_QUERY("the cursor is from another search");
    }
}
