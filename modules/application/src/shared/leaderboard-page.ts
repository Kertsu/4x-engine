import type { RankingPlace } from "@4x-engine/core";

const LEADERBOARD_PAGE_SIZE = 50;

/** How many entries to read for a page: one more, to know whether another page follows. */
export const LEADERBOARD_READ_LIMIT = LEADERBOARD_PAGE_SIZE + 1;

/**
 * The page of up to LEADERBOARD_READ_LIMIT entries, and the cursor of the one after it, which is
 * the place of the page's last entry: `<points>/<reachedAt ISO, or nothing>/<id>`. Null on the
 * last page.
 */
export function toLeaderboardPage<Entry extends RankingPlace<number | string>>(
    entries: Array<Entry>
): { page: Array<Entry>; next: string | null } {
    const page = entries.slice(0, LEADERBOARD_PAGE_SIZE);
    const last = page.at(-1);

    return {
        page,
        next:
            last && entries.length > page.length
                ? `${last.points}/${last.reachedAt?.toISOString() ?? ""}/${last.id}`
                : null,
    };
}
