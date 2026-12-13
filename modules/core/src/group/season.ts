import { GroupErrors } from "./group-errors.js";

/** A named stretch of a season (say prep, warm-up, ranked); only `ranked` ones count. */
export type SeasonPhase = { name: string; startsAt: Date; endsAt: Date; ranked: boolean };

/**
 * A league season: groups sit in ordered tiers (best first) and earn victory points in the
 * season's matches. Closing it moves the top `promote` of each tier up and the bottom `demote`
 * down, into `nextTiers`.
 */
export type Season = {
    id: string;
    /** Group ids per tier, best tier first. */
    tiers: Array<Array<string>>;
    promote: number;
    demote: number;
    matchIds: Array<string>;
    phases: Array<SeasonPhase>;
    createdAt: Date;
    closedAt: Date | null;
    /** The tiers for the next season, set when it is closed. */
    nextTiers: Array<Array<string>> | null;
};

/** What an operator asks for when creating a season. */
export type SeasonRequest = Pick<Season, "tiers" | "promote" | "demote" | "matchIds" | "phases">;

/**
 * A new, open season. Throws `INVALID_SEASON` for no tiers, an empty tier, a group in two tiers,
 * `promote` or `demote` that aren't whole numbers fitting together in every tier, or a phase that
 * doesn't end after it starts.
 */
export function createSeason(id: string, request: SeasonRequest, now: Date): Season {
    const { tiers, promote, demote, phases } = request;
    if (tiers.length === 0 || tiers.some((tier) => tier.length === 0)) {
        throw GroupErrors.INVALID_SEASON("a season needs at least one tier, none empty");
    }

    const seen = new Set<string>();
    for (const groupId of tiers.flat()) {
        if (seen.has(groupId)) {
            throw GroupErrors.INVALID_SEASON(`group "${groupId}" is in two tiers`);
        }
        seen.add(groupId);
    }

    const counts = [promote, demote];
    const smallest = Math.min(...tiers.map((tier) => tier.length));
    if (
        counts.some((count) => !Number.isInteger(count) || count < 0) ||
        promote + demote > smallest
    ) {
        throw GroupErrors.INVALID_SEASON(
            "promote and demote must be whole numbers that fit together in every tier"
        );
    }
    if (phases.some((phase) => phase.endsAt <= phase.startsAt)) {
        throw GroupErrors.INVALID_SEASON("a phase must end after it starts");
    }

    return { id, ...request, createdAt: now, closedAt: null, nextTiers: null };
}

/** One match window as a season counts it: when it started, who won it, for how much. */
export type SeasonWindow = { startsAt: Date; winnerGroupId: string | null; victoryPoints: number };

/** Each tier's groups by season victory points, most first, ties to the lower group id. */
export type SeasonStandings = { tiers: Array<Array<{ groupId: string; victoryPoints: number }>> };

/**
 * The season's standings from its matches' windows. A window counts only if it starts inside a
 * ranked phase; one won by a group outside the season counts for nobody.
 */
export function seasonStandings(season: Season, windows: Array<SeasonWindow>): SeasonStandings {
    const counted = windows.filter((window) =>
        season.phases.some(
            (phase) =>
                phase.ranked && window.startsAt >= phase.startsAt && window.startsAt < phase.endsAt
        )
    );
    const victoryPointsOf = (groupId: string) =>
        counted
            .filter((window) => window.winnerGroupId === groupId)
            .reduce((total, window) => total + window.victoryPoints, 0);

    return {
        tiers: season.tiers.map((tier) =>
            tier
                .map((groupId) => ({ groupId, victoryPoints: victoryPointsOf(groupId) }))
                .toSorted(
                    (left, right) =>
                        right.victoryPoints - left.victoryPoints ||
                        (left.groupId < right.groupId ? -1 : 1)
                )
        ),
    };
}

/**
 * Closes the season at `now`: in each tier, by `standings`, the top `promote` move a tier up
 * (none from the best tier) and the bottom `demote` a tier down (none from the last). A tier's next
 * groups are those that stayed, in rank order, then those coming down, then those coming up.
 *
 * Throws `SEASON_CLOSED` for a season closed already.
 */
export function closeSeason(season: Season, standings: SeasonStandings, now: Date): Season {
    if (season.closedAt !== null) {
        throw GroupErrors.SEASON_CLOSED();
    }

    const last = season.tiers.length - 1;
    const ranked = standings.tiers.map((tier) => tier.map((standing) => standing.groupId));
    const up = ranked.map((tier, index) => (index === 0 ? [] : tier.slice(0, season.promote)));
    const down = ranked.map((tier, index) =>
        index === last || season.demote === 0 ? [] : tier.slice(tier.length - season.demote)
    );
    const nextTiers = ranked.map((tier, index) => [
        ...tier.filter((groupId) => !up[index].includes(groupId) && !down[index].includes(groupId)),
        ...(down[index - 1] ?? []),
        ...(up[index + 1] ?? []),
    ]);

    return { ...season, closedAt: now, nextTiers };
}
