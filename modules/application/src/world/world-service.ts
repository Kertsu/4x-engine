import { randomUUID } from "node:crypto";

import {
    closeSeason,
    createMatch,
    createSeason,
    WorldErrors,
    matchStandings,
    openWorld,
    seasonStandings,
    REMOVED_WINDOW_BOARD,
    type Clock,
    type ContentPack,
    type WorldBoard,
    type EventWindow,
    type Match,
    type MatchRequest,
    type MatchWindowStanding,
    type Season,
    type SeasonRequest,
    type SeasonStandings,
    type SeasonWindow,
    type UnitOfWork,
    type World,
} from "@4x-engine/core";

import { recordAdminWrite } from "../admin/admin-audit.js";
import { requireFrozen, type EventFreezeService } from "../event/event-freeze-service.js";
import type { EventService } from "../event/event-service.js";
import { requireWorlds } from "./get-world.js";

/** A world as a client (or operator) sees it. */
export type WorldView = { id: string; number: number; name: string; openedAt: string };

/** The world as a client sees it, with its opening time as ISO. */
export function toWorldView(world: World): WorldView {
    return { ...world, openedAt: world.openedAt.toISOString() };
}

/** A match as a client (or operator) sees it. */
export type MatchView = Omit<Match, "createdAt"> & { createdAt: string };

/** A match and where it stands: per window, and each world's victory points. */
export type MatchStandingsView = MatchView & {
    windows: Array<MatchWindowStanding>;
    worlds: Array<{ worldId: string; victoryPoints: number }>;
};

/** A season as a client (or operator) sees it. */
export type SeasonView = Omit<Season, "phases" | "createdAt" | "closedAt"> & {
    phases: Array<{ name: string; startsAt: string; endsAt: string; ranked: boolean }>;
    createdAt: string;
    closedAt: string | null;
};

/** A season and its standings now: per tier, its worlds by victory points. */
export type SeasonStandingsView = SeasonView & { standings: SeasonStandings["tiers"] };

function toSeasonView(season: Season): SeasonView {
    return {
        ...season,
        phases: season.phases.map((phase) => ({
            ...phase,
            startsAt: phase.startsAt.toISOString(),
            endsAt: phase.endsAt.toISOString(),
        })),
        createdAt: season.createdAt.toISOString(),
        closedAt: season.closedAt?.toISOString() ?? null,
    };
}

function toMatchView(match: Match): MatchView {
    return { ...match, createdAt: match.createdAt.toISOString() };
}

/**
 * Worlds and the matches between them: opening worlds and matches for operators, standings for
 * all. What an operator changes takes the operator's name first, and is recorded with it.
 */
export class WorldService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly heavyReads: UnitOfWork,
        private readonly events: EventService,
        private readonly freezer: EventFreezeService
    ) {}

    /**
     * Opens the next world now, named `name` or after its number. Two opened at once get numbers
     * of their own: the second starts again after the first.
     */
    openWorld(actor: string, name?: string): Promise<WorldView> {
        return this.unitOfWork.run(async (repositories) => {
            const newest = await repositories.worlds.getNewest();
            const world = openWorld(randomUUID(), newest, name, this.clock.now());
            await repositories.worlds.insert(world);
            await recordAdminWrite(repositories, {
                at: world.openedAt,
                actor,
                action: "world.open",
                targetId: world.id,
                details: { number: world.number, name: world.name },
            });

            return toWorldView(world);
        });
    }

    /**
     * Creates a match. Throws `UNKNOWN_EVENT` for an unknown window or one past the event
     * history, `UNKNOWN_WORLD` for an unknown world, and what createMatch throws.
     */
    createMatch(actor: string, request: MatchRequest): Promise<MatchView> {
        // The windows are checked with the insert: cleanup keeps the worlds' points of a window
        // only if it sees the match.
        return this.unitOfWork.run(async (repositories) => {
            const windows = await this.events.getWindows(repositories, request.windowIds);
            const match = createMatch(this.pack, randomUUID(), request, windows, this.clock.now());
            await requireWorlds(repositories, match.worldIds);
            await repositories.matches.insert(match);
            const { formatId, worldIds, windowIds } = match;
            await recordAdminWrite(repositories, {
                at: match.createdAt,
                actor,
                action: "match.create",
                targetId: match.id,
                details: { formatId, worldIds, windowIds },
            });

            return toMatchView(match);
        });
    }

    /** Every match, newest first. */
    listMatches(): Promise<Array<MatchView>> {
        return this.unitOfWork.run(async (repositories) =>
            (await repositories.matches.list()).map(toMatchView)
        );
    }

    /**
     * The match's standings from each window's world ranking: frozen, or live and provisional
     * until the freeze, also past the window's due time. A window that no longer exists has an
     * empty, final board. Throws `UNKNOWN_MATCH` for an unknown match.
     */
    async matchStandings(matchId: string, reads = this.heavyReads): Promise<MatchStandingsView> {
        const match = await this.getMatch(matchId);
        const windows = await this.events.findWindows(match.windowIds);

        const boards: Array<WorldBoard> = [];
        for (const window of windows) {
            boards.push(
                window ? await this.events.worldBoard(window, reads) : REMOVED_WINDOW_BOARD
            );
        }

        return { ...toMatchView(match), ...matchStandings(this.pack, match, boards) };
    }

    /**
     * Creates a season. Throws `UNKNOWN_MATCH` for an unknown match, `UNKNOWN_WORLD` for an unknown
     * world, and what createSeason throws.
     */
    createSeason(actor: string, request: SeasonRequest): Promise<SeasonView> {
        return this.unitOfWork.run(async (repositories) => {
            for (const matchId of request.matchIds) {
                if (!(await repositories.matches.find(matchId))) {
                    throw WorldErrors.UNKNOWN_MATCH();
                }
            }
            const season = createSeason(randomUUID(), request, this.clock.now());
            await requireWorlds(repositories, season.tiers.flat());
            await repositories.seasons.insert(season);
            const view = toSeasonView(season);
            const { tiers, promote, demote, matchIds, phases } = view;
            await recordAdminWrite(repositories, {
                at: season.createdAt,
                actor,
                action: "season.create",
                targetId: season.id,
                details: { tiers, promote, demote, matchIds, phases },
            });

            return view;
        });
    }

    /** Every season, newest first. */
    listSeasons(): Promise<Array<SeasonView>> {
        return this.unitOfWork.run(async (repositories) =>
            (await repositories.seasons.list()).map(toSeasonView)
        );
    }

    /**
     * The season and its standings, reading its matches. Throws `UNKNOWN_SEASON` for an unknown
     * season.
     */
    async seasonStandings(seasonId: string): Promise<SeasonStandingsView> {
        const season = await this.getSeason(seasonId);

        const { tiers } = await this.standingsOf(season, this.heavyReads);

        return { ...toSeasonView(season), standings: tiers };
    }

    /**
     * Closes the season by its standings now, moving worlds between tiers. First it freezes the
     * windows of its matches that are due, so it never closes on provisional points; windows not
     * due yet count as they stand. Throws `UNKNOWN_SEASON` for an unknown season, `SEASON_CLOSED`
     * for a closed one, and `CONFLICT` when a due window can't be frozen yet (see
     * EventFreezeService.freezeWindows), naming the arrival that a refund it waits for waits for.
     *
     * Each window freezes in a transaction of its own, as the freeze loop would do it, and the
     * last one closes the season and records it. So a call that failed or crashed before that one
     * leaves no record, and the next call, which finds the windows frozen, writes the only one.
     */
    async closeSeason(actor: string, seasonId: string): Promise<SeasonStandingsView> {
        const open = await this.getSeason(seasonId);
        if (open.closedAt !== null) {
            throw WorldErrors.SEASON_CLOSED();
        }
        const windows: Array<EventWindow> = [];
        for (const matchId of open.matchIds) {
            const match = await this.getMatch(matchId);
            for (const window of await this.events.findWindows(match.windowIds)) {
                if (window) {
                    windows.push(window);
                }
            }
        }
        requireFrozen(await this.freezer.freezeWindows(windows));
        // Not on the heavy reads: players' lists never hold up an operator.
        const standings = await this.standingsOf(open, this.unitOfWork);

        return this.unitOfWork.run(async (repositories) => {
            const season = await repositories.seasons.findForUpdate(seasonId);
            if (!season) {
                throw WorldErrors.UNKNOWN_SEASON();
            }
            const now = this.clock.now();
            const closed = closeSeason(season, standings, now);
            await repositories.seasons.close(closed);
            await recordAdminWrite(repositories, {
                at: now,
                actor,
                action: "season.close",
                targetId: season.id,
                details: {
                    standings: standings.tiers,
                    before: { tiers: season.tiers },
                    after: { tiers: closed.nextTiers },
                },
            });

            return { ...toSeasonView(closed), standings: standings.tiers };
        });
    }

    /** The season's standings from every window of its matches. */
    private async standingsOf(season: Season, reads: UnitOfWork): Promise<SeasonStandings> {
        const windows: Array<SeasonWindow> = [];
        for (const matchId of season.matchIds) {
            const match = await this.getMatch(matchId);
            const starts = await this.events.findWindows(match.windowIds);
            const { windows: played } = await this.matchStandings(matchId, reads);
            // A window that no longer exists is won by nobody, so it counts for no phase.
            played.forEach((window, index) => {
                const startsAt = starts[index]?.startsAt;
                if (startsAt) {
                    windows.push({ ...window, startsAt });
                }
            });
        }

        return seasonStandings(season, windows);
    }

    private async getMatch(matchId: string): Promise<Match> {
        const match = await this.unitOfWork.run((repositories) =>
            repositories.matches.find(matchId)
        );
        if (!match) {
            throw WorldErrors.UNKNOWN_MATCH();
        }

        return match;
    }

    private async getSeason(seasonId: string): Promise<Season> {
        const season = await this.unitOfWork.run((repositories) =>
            repositories.seasons.find(seasonId)
        );
        if (!season) {
            throw WorldErrors.UNKNOWN_SEASON();
        }

        return season;
    }
}
