import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    assignGroup,
    emptyProgress,
    foundBase,
    groupAt,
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
/** 200 beta gathered at 100 by a base in `groupId`. */
const fact = (groupId: string | null) => ({
    kind: "resource.gathered",
    occurredAt: at(100),
    allianceId: null,
    groupId,
    attributes: { resourceId: "beta", amount: 200, nodeLevel: 1 },
});

describe("groups", () => {
    it("closes the base's stint and opens the next when it is assigned", () => {
        const first = assignGroup(base(), "g1", at(10));
        expect(first.groups).toEqual([{ groupId: "g1", joinedAt: at(10), leftAt: null }]);
        expect(assignGroup(first, "g1", at(20))).toBe(first);

        const moved = assignGroup(first, "g2", at(20));
        expect(moved.groups).toEqual([
            { groupId: "g1", joinedAt: at(10), leftAt: at(20) },
            { groupId: "g2", joinedAt: at(20), leftAt: null },
        ]);
        expect(assignGroup(moved, null, at(30)).groups.at(-1)).toEqual({
            groupId: "g2",
            joinedAt: at(20),
            leftAt: at(30),
        });
    });

    it("finds the group at a moment: a stint covers (joinedAt, leftAt]", () => {
        const { groups } = assignGroup(assignGroup(base(), "g1", at(10)), "g2", at(20));
        expect(groupAt(groups, at(10))).toBeNull();
        expect(groupAt(groups, at(11))).toBe("g1");
        expect(groupAt(groups, at(20))).toBe("g1");
        expect(groupAt(groups, at(21))).toBe("g2");
        expect(groupAt([], at(21))).toBeNull();
    });

    it("weights group points by the group coefficient, the rule's over the template's", () => {
        const template = pack.events.find((t) => t.id === "gather-sprint")!;
        const weighted: EventTemplate = { ...template, scopes: { group: 3 } };
        // 20 per 200 beta and 5 per gather, each × 3.
        expect(scoreFact(weighted, fact("g"), "group")).toBe(75);
        expect(scoreFact({ ...weighted, scopes: {} }, fact("g"), "group")).toBe(25);
    });

    it("validates group coefficients at boot", () => {
        expect(() =>
            parseContentPack({
                ...files,
                events: [
                    {
                        id: "x",
                        durationSeconds: 60,
                        scopes: { group: -1 },
                        rules: [{ on: "resource.gathered", points: 1 }],
                    },
                ],
            })
        ).toThrow(/scopes/);
    });

    it("gives group points to the group recorded on the fact", () => {
        const c = { ...base(), events: [emptyProgress(w)] };
        const scored = [fact("g1"), fact("g2"), fact(null)].reduce(
            (current, next) => recordFact(pack, current, next),
            c
        );
        expect(scored.events[0]).toMatchObject({ points: 75, groupPoints: { g1: 25, g2: 25 } });
    });

    it("records the base's group at the moment a fact lands", () => {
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
        const grouped = assignGroup(assignGroup(base(), "g1", at(-10)), "g2", at(100));
        const c: Base = {
            ...grouped,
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
        expect(settle(sprint, c, at(400)).events[0].groupPoints).toEqual({ g1: 1 });
    });
});
