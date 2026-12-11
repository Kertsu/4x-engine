import { randomUUID } from "node:crypto";

import {
    assignGroup,
    CommonErrors,
    createMatch,
    GroupErrors,
    matchStandings,
    type Clock,
    type ContentPack,
    type Match,
    type MatchRequest,
    type MatchWindowStanding,
    type UnitOfWork,
} from "@4x-engine/core";

import { settleColony } from "../colony/colony-settlement.js";
import type { EventService } from "../event/event-service.js";

/** A colony's group now, as an operator sees it. */
export type ColonyGroupView = { colonyId: string; groupId: string | null };

/** A match as a client (or operator) sees it. */
export type MatchView = Omit<Match, "createdAt"> & { createdAt: string };

/** A match and where it stands: per window, and each group's victory points. */
export type MatchStandingsView = MatchView & {
    windows: MatchWindowStanding[];
    groups: { groupId: string; victoryPoints: number }[];
};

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
     * Puts the colony in `groupId` (null: in none) from now on, settling it first so what landed
     * before counts for its old group. Throws `NOT_FOUND` for an unknown colony.
     */
    assignGroup(colonyId: string, groupId: string | null): Promise<ColonyGroupView> {
        return this.unitOfWork.run(async (repositories) => {
            const colony = await repositories.colonies.findByIdForUpdate(colonyId);
            if (!colony) {
                throw CommonErrors.NOT_FOUND("colony not found");
            }
            const now = this.clock.now();

            const settled = await settleColony(this.pack, repositories, colony, now);
            await repositories.colonies.update(assignGroup(settled, groupId, now));

            return { colonyId, groupId };
        });
    }

    /**
     * Creates a match. Throws `UNKNOWN_EVENT` for an unknown window, and what createMatch throws.
     */
    async createMatch(request: MatchRequest): Promise<MatchView> {
        const windows = await this.events.getWindows(request.windowIds);

        return this.unitOfWork.run(async (repositories) => {
            const match = createMatch(this.pack, randomUUID(), request, windows, this.clock.now());
            await repositories.matches.insert(match);

            return toMatchView(match);
        });
    }

    /** Every match, newest first. */
    listMatches(): Promise<MatchView[]> {
        return this.unitOfWork.run(async (repositories) =>
            (await repositories.matches.list()).map(toMatchView)
        );
    }

    /**
     * The match's standings. Reads each window's group leaderboard, which finalises a window that
     * is due. Throws `UNKNOWN_MATCH` for an unknown match.
     */
    async matchStandings(matchId: string): Promise<MatchStandingsView> {
        const match = await this.unitOfWork.run((repositories) =>
            repositories.matches.find(matchId)
        );
        if (!match) {
            throw GroupErrors.UNKNOWN_MATCH();
        }

        const boards = [];
        for (const windowId of match.windowIds) {
            boards.push(await this.events.leaderboard(windowId, "group"));
        }

        return { ...toMatchView(match), ...matchStandings(this.pack, match, boards) };
    }
}
