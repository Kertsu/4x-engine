import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    assignWorld,
    emptyProgress,
    foundBase,
    worldAt,
    parseContentPack,
    recordFact,
    scoreFact,
    settle,
    type Base,
    type EventTemplate,
    type EventWindow,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
    research: load("research.json"),
    roles: load("roles.json"),
    events: load("events.json"),
    map: { ...load("map.json"), baseSize: 1 },
};
const pack = parseContentPack(files);

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const w: EventWindow = {
    id: "w",
    templateId: "gather-sprint",
    startsAt: at(0),
    endsAt: at(3600),
    createdAt: t0,
};
const base = (): Base => foundBase(pack, { id: "a", accountId: "a" }, t0);
/** 200 beta gathered at 100 by a base in `worldId`. */
const fact = (worldId: string | null) => ({
    kind: "resource.gathered",
    occurredAt: at(100),
    allianceId: null,
    worldId,
    attributes: { resourceId: "beta", amount: 200, nodeLevel: 1 },
});

describe("worlds", () => {
    it("closes the base's stint and opens the next when it is assigned", () => {
        const first = assignWorld(base(), "g1", at(10));
        expect(first.worlds).toEqual([{ worldId: "g1", joinedAt: at(10), leftAt: null }]);
        expect(assignWorld(first, "g1", at(20))).toBe(first);

        const moved = assignWorld(first, "g2", at(20));
        expect(moved.worlds).toEqual([
            { worldId: "g1", joinedAt: at(10), leftAt: at(20) },
            { worldId: "g2", joinedAt: at(20), leftAt: null },
        ]);
        expect(assignWorld(moved, null, at(30)).worlds.at(-1)).toEqual({
            worldId: "g2",
            joinedAt: at(20),
            leftAt: at(30),
        });
    });

    it("finds the world at a moment: a stint covers (joinedAt, leftAt]", () => {
        const { worlds } = assignWorld(assignWorld(base(), "g1", at(10)), "g2", at(20));
        expect(worldAt(worlds, at(10))).toBeNull();
        expect(worldAt(worlds, at(11))).toBe("g1");
        expect(worldAt(worlds, at(20))).toBe("g1");
        expect(worldAt(worlds, at(21))).toBe("g2");
        expect(worldAt([], at(21))).toBeNull();
    });

    it("weights world points by the world coefficient, the rule's over the template's", () => {
        const template = pack.events.find((t) => t.id === "gather-sprint")!;
        const weighted: EventTemplate = { ...template, scopes: { world: 3 } };
        // 20 per 200 beta and 5 per gather, each × 3.
        expect(scoreFact(weighted, fact("g"), "world")).toBe(75);
        expect(scoreFact({ ...weighted, scopes: {} }, fact("g"), "world")).toBe(25);
    });

    it("validates world coefficients at boot", () => {
        expect(() =>
            parseContentPack({
                ...files,
                events: [
                    {
                        id: "x",
                        durationSeconds: 60,
                        scopes: { world: -1 },
                        rules: [{ on: "resource.gathered", points: 1 }],
                    },
                ],
            })
        ).toThrow(/scopes/);
    });

    it("gives world points to the world recorded on the fact", () => {
        const c = { ...base(), events: [emptyProgress(w)] };
        const scored = [fact("g1"), fact("g2"), fact(null)].reduce(
            (current, next) => recordFact(pack, current, next),
            c
        );
        expect(scored.events[0]).toMatchObject({ points: 75, worldPoints: { g1: 25, g2: 25 } });
    });

    it("records the base's world at the moment a fact lands", () => {
        const sprint = parseContentPack({
            ...files,
            events: [
                {
                    id: "growth",
                    durationSeconds: 60,
                    rules: [{ on: "building.upgraded", points: 1 }],
                },
            ],
        });
        const moved = assignWorld(assignWorld(base(), "g1", at(-10)), "g2", at(100));
        const c: Base = {
            ...moved,
            buildQueue: [
                {
                    id: "job",
                    startedAt: t0,
                    endsAt: at(50),
                    buildingId: "storehouse",
                    targetLevel: 1,
                },
            ],
            events: [emptyProgress({ ...w, templateId: "growth" })],
        };
        expect(settle(sprint, c, at(400)).events[0].worldPoints).toEqual({ g1: 1 });
    });
});
