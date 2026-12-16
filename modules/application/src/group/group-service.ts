import { randomUUID } from "node:crypto";

import {
    assignGroup,
    closeSeason,
    CommonErrors,
    createMatch,
    createSeason,
    GroupErrors,
    matchStandings,
    seasonStandings,
    REMOVED_WINDOW_BOARD,
    type Clock,
    type ContentPack,
    type GroupBoard,
    type Match,
    type MatchRequest,
    type MatchWindowStanding,
    type Season,
    type SeasonRequest,
    type SeasonStandings,
    type SeasonWindow,
    type UnitOfWork,
} from "@4x-engine/core";

import { settleBase } from "../base/base-settlement.js";
import type { EventService } from "../event/event-service.js";

/** A base's group now, as an operator sees it. */
export type BaseGroupView = { baseId: string; groupId: string | null };

/** A match as a client (or operator) sees it. */
export type MatchView = Omit<Match, "createdAt"> & { createdAt: string };

/** A match and where it stands: per window, and each group's victory points. */
export type MatchStandingsView = MatchView & {
    windows: Array<MatchWindowStanding>;
    groups: Array<{ groupId: string; victoryPoints: number }>;
};

/** A season as a client (or operator) sees it. */
export type SeasonView = Omit<Season, "phases" | "createdAt" | "closedAt"> & {
    phases: Array<{ name: string; startsAt: string; endsAt: string; ranked: boolean }>;
    createdAt: string;
    closedAt: string | null;
};

/** A season and its standings now: per tier, its groups by victory points. */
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

/** Groups and the matches between them: assignment and matches for operators, standings for all. */
export class GroupService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly events: EventService
    ) {}

    /**
     * Puts the base in `groupId` (null: in none) from now on, settling it first so what landed
     * before counts for its old group. A move drops its request to join an alliance, which can only
     * be one of its old group. Throws `NOT_FOUND` for an unknown base, `IN_ALLIANCE`
     * for a move out of its group while it is in an alliance, or `NAME_TAKEN` if its name already
     * exists in the destination group.
     */
    assignGroup(baseId: string, groupId: string | null): Promise<BaseGroupView> {
        return this.unitOfWork.run(async (repositories) => {
            const base = await repositories.bases.findByIdForUpdate(baseId);
            if (!base) {
                throw CommonErrors.NOT_FOUND("base not found");
            }
            const now = this.clock.now();

            const settled = await settleBase(this.pack, repositories, base, now);
            const moved = assignGroup(settled, groupId, now);
            if (moved !== settled) {
                // Under the base's lock: joining, founding and asking to join lock it too.
                if (await repositories.alliances.allianceOf(baseId)) {
                    throw GroupErrors.IN_ALLIANCE("leave the alliance first");
                }
                await repositories.alliances.deleteRequest(baseId);
            }
            await repositories.bases.update(moved);

            return { baseId, groupId };
        });
    }

    /**
     * Creates a match. Throws `UNKNOWN_EVENT` for an unknown window or one past the event
     * history, and what createMatch throws.
     */
    createMatch(request: MatchRequest): Promise<MatchView> {
        // The windows are checked with the insert: cleanup keeps the groups' points of a window
        // only if it sees the match.
        return this.unitOfWork.run(async (repositories) => {
            const windows = await this.events.getWindows(repositories, request.windowIds);
            const match = createMatch(this.pack, randomUUID(), request, windows, this.clock.now());
            await repositories.matches.insert(match);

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
     * The match's standings. Reads each window's group ranking, which finalises a window that
     * is due; a window that no longer exists has an empty, final board. Throws `UNKNOWN_MATCH`
     * for an unknown match.
     */
    async matchStandings(matchId: string): Promise<MatchStandingsView> {
        const match = await this.getMatch(matchId);
        const windows = await this.events.findWindows(match.windowIds);

        const boards: Array<GroupBoard> = [];
        for (const window of windows) {
            boards.push(window ? await this.events.groupBoard(window) : REMOVED_WINDOW_BOARD);
        }

        return { ...toMatchView(match), ...matchStandings(this.pack, match, boards) };
    }

    /** Creates a season. Throws `UNKNOWN_MATCH` for an unknown match, and what createSeason throws. */
    createSeason(request: SeasonRequest): Promise<SeasonView> {
        return this.unitOfWork.run(async (repositories) => {
            for (const matchId of request.matchIds) {
                if (!(await repositories.matches.find(matchId))) {
                    throw GroupErrors.UNKNOWN_MATCH();
                }
            }
            const season = createSeason(randomUUID(), request, this.clock.now());
            await repositories.seasons.insert(season);

            return toSeasonView(season);
        });
    }

    /** Every season, newest first. */
    listSeasons(): Promise<Array<SeasonView>> {
        return this.unitOfWork.run(async (repositories) =>
            (await repositories.seasons.list()).map(toSeasonView)
        );
    }

    /**
     * The season and its standings, reading its matches (which finalises their due windows).
     * Throws `UNKNOWN_SEASON` for an unknown season.
     */
    async seasonStandings(seasonId: string): Promise<SeasonStandingsView> {
        const season = await this.getSeason(seasonId);

        return { ...toSeasonView(season), standings: (await this.standingsOf(season)).tiers };
    }

    /**
     * Closes the season by its standings now, moving groups between tiers. Throws
     * `UNKNOWN_SEASON` for an unknown season and `SEASON_CLOSED` for a closed one.
     */
    async closeSeason(seasonId: string): Promise<SeasonStandingsView> {
        const standings = await this.standingsOf(await this.getSeason(seasonId));

        return this.unitOfWork.run(async (repositories) => {
            const season = await repositories.seasons.findForUpdate(seasonId);
            if (!season) {
                throw GroupErrors.UNKNOWN_SEASON();
            }
            const closed = closeSeason(season, standings, this.clock.now());
            await repositories.seasons.close(closed);

            return { ...toSeasonView(closed), standings: standings.tiers };
        });
    }

    /** The season's standings from every window of its matches. */
    private async standingsOf(season: Season): Promise<SeasonStandings> {
        const windows: Array<SeasonWindow> = [];
        for (const matchId of season.matchIds) {
            const match = await this.getMatch(matchId);
            const starts = await this.events.findWindows(match.windowIds);
            const { windows: played } = await this.matchStandings(matchId);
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
            throw GroupErrors.UNKNOWN_MATCH();
        }

        return match;
    }

    private async getSeason(seasonId: string): Promise<Season> {
        const season = await this.unitOfWork.run((repositories) =>
            repositories.seasons.find(seasonId)
        );
        if (!season) {
            throw GroupErrors.UNKNOWN_SEASON();
        }

        return season;
    }
}
