import type { ContentPack, MatchFormat } from "../content/content-pack.js";
import type { Standing } from "../event/event-ranking.js";
import type { EventWindow } from "../event/event.js";
import { GroupErrors } from "./group-errors.js";

/** The fewest groups a match pairs. */
export const MIN_MATCH_GROUPS = 2;

/**
 * Groups pitted against each other over event windows, one per entry of the pack format's
 * `victoryPoints`: each window's winner gets that entry's victory points.
 */
export type Match = {
    id: string;
    formatId: string;
    groupIds: Array<string>;
    /** In the format's order: the window at index i pays `victoryPoints[i]`. */
    windowIds: Array<string>;
    createdAt: Date;
};

/** What an operator asks for when creating a match. */
export type MatchRequest = { formatId: string; groupIds: Array<string>; windowIds: Array<string> };

/**
 * A new match. `windows` are the request's windows, already found.
 *
 * Throws `UNKNOWN_MATCH_FORMAT` for a format the pack doesn't have, and `INVALID_MATCH` for fewer
 * than two groups, a repeated group or window, or not one window per victory-point entry.
 */
export function createMatch(
    pack: ContentPack,
    id: string,
    request: MatchRequest,
    windows: Array<EventWindow>,
    now: Date
): Match {
    const format = matchFormatOf(pack, request.formatId);
    if (!format) {
        throw GroupErrors.UNKNOWN_MATCH_FORMAT(`unknown match format "${request.formatId}"`);
    }
    if (new Set(request.groupIds).size !== request.groupIds.length) {
        throw GroupErrors.INVALID_MATCH("a group can't be in a match twice");
    }
    if (request.groupIds.length < MIN_MATCH_GROUPS) {
        throw GroupErrors.INVALID_MATCH(`a match needs at least ${MIN_MATCH_GROUPS} groups`);
    }
    if (new Set(windows.map((window) => window.id)).size !== windows.length) {
        throw GroupErrors.INVALID_MATCH("a window can't be in a match twice");
    }
    if (windows.length !== format.victoryPoints.length) {
        throw GroupErrors.INVALID_MATCH(
            `format "${format.id}" needs ${format.victoryPoints.length} windows`
        );
    }

    return {
        id,
        formatId: format.id,
        groupIds: request.groupIds,
        windowIds: windows.map((window) => window.id),
        createdAt: now,
    };
}

/** The match format, or undefined if the pack doesn't have it. */
export function matchFormatOf(pack: ContentPack, formatId: string): MatchFormat | undefined {
    return pack.matches.find((format) => format.id === formatId);
}

/** A window's group standings: frozen once it is finalised, live before. */
export type GroupBoard = { final: boolean; entries: Array<Standing> };

/**
 * The board of a match window that no longer exists (deleted while upcoming, or past the end of
 * a stopped schedule): nobody scores in it, so it is final and won by nobody.
 */
export const REMOVED_WINDOW_BOARD: GroupBoard = { final: true, entries: [] };

/** One window of a match: each match group's points, and the winner once it is final. */
export type MatchWindowStanding = {
    windowId: string;
    victoryPoints: number;
    final: boolean;
    /** Points by group id, for every group in the match. */
    points: Record<string, number>;
    /** Null until the window is final, and when no group leads alone with points. */
    winnerGroupId: string | null;
};

/** Where a match stands: its windows, and each group's victory points, most first. */
export type MatchStandings = {
    windows: Array<MatchWindowStanding>;
    groups: Array<{ groupId: string; victoryPoints: number }>;
};

/**
 * The match's standings from each window's group board, in the match's window order. A final
 * window's victory points go to the match group with the most points; groups outside the match
 * don't count, and a tie at the top wins nothing. Groups are listed by victory points, ties to
 * the lower group id.
 */
export function matchStandings(
    pack: ContentPack,
    match: Match,
    boards: Array<GroupBoard>
): MatchStandings {
    const victoryPoints = matchFormatOf(pack, match.formatId)?.victoryPoints ?? [];
    const windows = match.windowIds.map((windowId, index) => {
        const board = boards[index];
        const points = Object.fromEntries(
            match.groupIds.map((groupId) => [
                groupId,
                board.entries.find((entry) => entry.id === groupId)?.points ?? 0,
            ])
        );

        return {
            windowId,
            victoryPoints: victoryPoints[index] ?? 0,
            final: board.final,
            points,
            winnerGroupId: board.final ? leaderOf(points) : null,
        };
    });
    const groups = match.groupIds
        .map((groupId) => ({
            groupId,
            victoryPoints: windows
                .filter((window) => window.winnerGroupId === groupId)
                .reduce((total, window) => total + window.victoryPoints, 0),
        }))
        .toSorted(
            (left, right) =>
                right.victoryPoints - left.victoryPoints || (left.groupId < right.groupId ? -1 : 1)
        );

    return { windows, groups };
}

/** The id with the most points, if it has some and leads alone. */
function leaderOf(points: Record<string, number>): string | null {
    const [first, second] = Object.entries(points).toSorted(([, left], [, right]) => right - left);
    if (!first || first[1] === 0 || (second && second[1] === first[1])) {
        return null;
    }

    return first[0];
}
