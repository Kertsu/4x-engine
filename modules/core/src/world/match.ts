import type { ContentPack, MatchFormat } from "../content/content-pack.js";
import type { Standing } from "../event/event-ranking.js";
import { isForWorld, type EventWindow } from "../event/event.js";
import { WorldErrors } from "./world-errors.js";

/** The fewest worlds a match pairs. */
export const MIN_MATCH_WORLDS = 2;

/**
 * Worlds pitted against each other over event windows, one per entry of the pack format's
 * `victoryPoints`: each window's winner gets that entry's victory points.
 */
export type Match = {
    id: string;
    formatId: string;
    worldIds: Array<string>;
    /** In the format's order: the window at index i pays `victoryPoints[i]`. */
    windowIds: Array<string>;
    createdAt: Date;
};

/** What an operator asks for when creating a match. */
export type MatchRequest = { formatId: string; worldIds: Array<string>; windowIds: Array<string> };

/**
 * A new match. `windows` are the request's windows, already found.
 *
 * Throws `UNKNOWN_MATCH_FORMAT` for a format the pack doesn't have, and `INVALID_MATCH` for fewer
 * than two worlds, a repeated world or window, not one window per victory-point entry, or a window
 * that isn't for one of the worlds, which could never win it.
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
        throw WorldErrors.UNKNOWN_MATCH_FORMAT(`unknown match format "${request.formatId}"`);
    }
    if (new Set(request.worldIds).size !== request.worldIds.length) {
        throw WorldErrors.INVALID_MATCH("a world can't be in a match twice");
    }
    if (request.worldIds.length < MIN_MATCH_WORLDS) {
        throw WorldErrors.INVALID_MATCH(`a match needs at least ${MIN_MATCH_WORLDS} worlds`);
    }
    if (new Set(windows.map((window) => window.id)).size !== windows.length) {
        throw WorldErrors.INVALID_MATCH("a window can't be in a match twice");
    }
    if (windows.length !== format.victoryPoints.length) {
        throw WorldErrors.INVALID_MATCH(
            `format "${format.id}" needs ${format.victoryPoints.length} windows`
        );
    }
    for (const window of windows) {
        const leftOut = request.worldIds.find((worldId) => !isForWorld(window, worldId));
        if (leftOut !== undefined) {
            throw WorldErrors.INVALID_MATCH(`window ${window.id} isn't for world "${leftOut}"`);
        }
    }

    return {
        id,
        formatId: format.id,
        worldIds: request.worldIds,
        windowIds: windows.map((window) => window.id),
        createdAt: now,
    };
}

/** The match format, or undefined if the pack doesn't have it. */
export function matchFormatOf(pack: ContentPack, formatId: string): MatchFormat | undefined {
    return pack.matches.find((format) => format.id === formatId);
}

/** A window's world standings: frozen once it is finalised, live before. */
export type WorldBoard = { final: boolean; entries: Array<Standing> };

/**
 * The board of a match window that no longer exists (deleted while upcoming, or past the end of
 * a stopped schedule): nobody scores in it, so it is final and won by nobody.
 */
export const REMOVED_WINDOW_BOARD: WorldBoard = { final: true, entries: [] };

/** One window of a match: each match world's points, and the winner once it is final. */
export type MatchWindowStanding = {
    windowId: string;
    victoryPoints: number;
    final: boolean;
    /** Points by world id, for every world in the match. */
    points: Record<string, number>;
    /** Null until the window is final, and when no world leads alone with points. */
    winnerWorldId: string | null;
};

/** Where a match stands: its windows, and each world's victory points, most first. */
export type MatchStandings = {
    windows: Array<MatchWindowStanding>;
    worlds: Array<{ worldId: string; victoryPoints: number }>;
};

/**
 * The match's standings from each window's world board, in the match's window order. A final
 * window's victory points go to the match world with the most points; worlds outside the match
 * don't count, and a tie at the top wins nothing. Worlds are listed by victory points, ties to
 * the lower world id.
 */
export function matchStandings(
    pack: ContentPack,
    match: Match,
    boards: Array<WorldBoard>
): MatchStandings {
    const victoryPoints = matchFormatOf(pack, match.formatId)?.victoryPoints ?? [];
    const windows = match.windowIds.map((windowId, index) => {
        const board = boards[index];
        const points = Object.fromEntries(
            match.worldIds.map((worldId) => [
                worldId,
                board.entries.find((entry) => entry.id === worldId)?.points ?? 0,
            ])
        );

        return {
            windowId,
            victoryPoints: victoryPoints[index] ?? 0,
            final: board.final,
            points,
            winnerWorldId: board.final ? leaderOf(points) : null,
        };
    });
    const worlds = match.worldIds
        .map((worldId) => ({
            worldId,
            victoryPoints: windows
                .filter((window) => window.winnerWorldId === worldId)
                .reduce((total, window) => total + window.victoryPoints, 0),
        }))
        .toSorted(
            (left, right) =>
                right.victoryPoints - left.victoryPoints || (left.worldId < right.worldId ? -1 : 1)
        );

    return { windows, worlds };
}

/** The id with the most points, if it has some and leads alone. */
function leaderOf(points: Record<string, number>): string | null {
    const [first, second] = Object.entries(points).toSorted(([, left], [, right]) => right - left);
    if (!first || first[1] === 0 || (second && second[1] === first[1])) {
        return null;
    }

    return first[0];
}
