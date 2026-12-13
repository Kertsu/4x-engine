import { describe, expect, it } from "vitest";

import { closeSeason, createSeason, seasonStandings } from "../src/index.js";

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const request = {
    tiers: [
        ["a", "b", "c"],
        ["d", "e", "f"],
        ["g", "h"],
    ],
    promote: 1,
    demote: 1,
    matchIds: ["m"],
    phases: [
        { name: "prep", startsAt: at(0), endsAt: at(100), ranked: false },
        { name: "ranked", startsAt: at(100), endsAt: at(1000), ranked: true },
    ],
};

/** Match windows that started at the given offsets, won by these groups for these points. */
const match = (wins: Array<[number, string, number]>) =>
    wins.map(([start, winnerGroupId, victoryPoints]) => ({
        startsAt: at(start),
        winnerGroupId,
        victoryPoints,
    }));

describe("seasons", () => {
    it("validates tiers, counts and phases", () => {
        const invalid = (changes: object) => () =>
            createSeason("s", { ...request, ...changes }, t0);
        expect(invalid({ tiers: [] })).toThrow("at least one tier");
        expect(invalid({ tiers: [["a"], ["a"]] })).toThrow('group "a" is in two tiers');
        expect(invalid({ promote: -1 })).toThrow("promote");
        expect(invalid({ demote: 4 })).toThrow("demote");
        expect(
            invalid({ phases: [{ name: "x", startsAt: at(5), endsAt: at(5), ranked: true }] })
        ).toThrow("must end after it starts");
        expect(createSeason("s", request, t0)).toMatchObject({ id: "s", closedAt: null });
    });

    it("counts victory points only from windows that start in a ranked phase", () => {
        const season = createSeason("s", request, t0);
        const standings = seasonStandings(
            season,
            match([
                [50, "a", 5],
                [200, "b", 1],
                [300, "b", 1],
                [500, "e", 3],
                [2000, "a", 9],
            ])
        );
        expect(standings.tiers[0]).toEqual([
            { groupId: "b", victoryPoints: 2 },
            { groupId: "a", victoryPoints: 0 },
            { groupId: "c", victoryPoints: 0 },
        ]);
        expect(standings.tiers[1][0]).toEqual({ groupId: "e", victoryPoints: 3 });
    });

    it("promotes the top and demotes the bottom of each tier when closed, once", () => {
        const season = createSeason("s", request, t0);
        const standings = seasonStandings(
            season,
            match([
                [200, "b", 1],
                [300, "e", 1],
            ])
        );
        const closed = closeSeason(season, standings, at(2000));
        expect(closed.closedAt).toEqual(at(2000));
        // Tier 1: b, a, c → c down. Tier 2: e, d, f → e up, f down. Tier 3: g, h → g up.
        expect(closed.nextTiers).toEqual([
            ["b", "a", "e"],
            ["d", "c", "g"],
            ["h", "f"],
        ]);
        expect(() => closeSeason(closed, standings, at(3000))).toThrow("SEASON_CLOSED");
    });
});
