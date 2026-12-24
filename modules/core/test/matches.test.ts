import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { createMatch, matchStandings, parseContentPack, type EventWindow } from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    items: load("items.json"),
    research: load("research.json"),
    events: load("events.json"),
    matches: load("matches.json"),
};
const pack = parseContentPack(files);

const t0 = new Date("2026-01-01T00:00:00Z");
const window = (id: string): EventWindow => ({
    id,
    templateId: "gather-race",
    startsAt: t0,
    endsAt: t0,
    createdAt: t0,
    worldIds: null,
});
const request = {
    formatId: "weekly",
    worldIds: ["red", "blue"],
    windowIds: ["w1", "w2", "w3"],
};
const windows = ["w1", "w2", "w3"].map(window);
const withMatches = (matches: Array<object>) => () => parseContentPack({ ...files, matches });

describe("matches", () => {
    it("validates match formats at boot", () => {
        expect(
            withMatches([
                { id: "a", victoryPoints: [] },
                { id: "b", victoryPoints: [1.5] },
            ])
        ).toThrow(/matches\[0\]\.victoryPoints[\s\S]*matches\[1\]\.victoryPoints/);
        expect(
            withMatches([
                { id: "c", victoryPoints: [1] },
                { id: "c", victoryPoints: [1] },
            ])
        ).toThrow('duplicate match format "c"');
    });

    it("pairs worlds over one window per victory-point entry of the format", () => {
        expect(createMatch(pack, "m", request, windows, t0)).toEqual({
            id: "m",
            ...request,
            createdAt: t0,
        });
        expect(() => createMatch(pack, "m", { ...request, formatId: "x" }, windows, t0)).toThrow(
            'unknown match format "x"'
        );
        const invalid = (changes: object) => () =>
            createMatch(pack, "m", { ...request, ...changes }, windows, t0);
        expect(invalid({ worldIds: ["red"] })).toThrow("at least 2 worlds");
        expect(invalid({ worldIds: ["red", "red"] })).toThrow("world can't be in a match twice");
        const over = (ids: Array<string>) => () =>
            createMatch(pack, "m", { ...request, windowIds: ids }, ids.map(window), t0);
        expect(over(["w1", "w2"])).toThrow('format "weekly" needs 3 windows');
        expect(over(["w1", "w1", "w2"])).toThrow("window can't be in a match twice");
        const withThird = (worldIds: Array<string>) => () =>
            createMatch(pack, "m", request, [...windows.slice(1), { ...windows[0], worldIds }], t0);
        expect(withThird(["blue", "green", "red"])).not.toThrow();
        expect(withThird(["green", "red"])).toThrow('window w1 isn\'t for world "blue"');
    });

    it("gives each final window's victory points to the match world with the most points", () => {
        const match = createMatch(pack, "m", request, windows, t0);
        const standings = matchStandings(pack, match, [
            // Worlds outside the match don't count, and a world without points isn't listed.
            {
                final: true,
                entries: [
                    { id: "green", points: 90 },
                    { id: "blue", points: 30 },
                    { id: "red", points: 20 },
                ],
            },
            // A tie wins nothing.
            {
                final: true,
                entries: [
                    { id: "blue", points: 10 },
                    { id: "red", points: 10 },
                ],
            },
            // Not final yet: points are live, nobody has won.
            { final: false, entries: [{ id: "red", points: 50 }] },
        ]);

        expect(standings.windows).toEqual([
            {
                windowId: "w1",
                victoryPoints: 1,
                final: true,
                points: { red: 20, blue: 30 },
                winnerWorldId: "blue",
            },
            {
                windowId: "w2",
                victoryPoints: 1,
                final: true,
                points: { red: 10, blue: 10 },
                winnerWorldId: null,
            },
            {
                windowId: "w3",
                victoryPoints: 3,
                final: false,
                points: { red: 50, blue: 0 },
                winnerWorldId: null,
            },
        ]);
        expect(standings.worlds).toEqual([
            { worldId: "blue", victoryPoints: 1 },
            { worldId: "red", victoryPoints: 0 },
        ]);
    });
});
