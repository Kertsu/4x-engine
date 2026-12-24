import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    emptyProgress,
    foundBase,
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
    worldIds: null,
};
const base = (): Base => foundBase(pack, { id: "a", accountId: "a", homeWorldId: "g1" }, t0);
/** 200 beta gathered at 100 by a base of `worldId`. */
const fact = (worldId: string) => ({
    kind: "resource.gathered",
    occurredAt: at(100),
    allianceId: null,
    worldId,
    attributes: { resourceId: "beta", amount: 200, nodeLevel: 1 },
});

describe("worlds", () => {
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
        const scored = [fact("g1"), fact("g2"), fact("g1")].reduce(
            (current, next) => recordFact(pack, current, next),
            c
        );
        expect(scored.events[0]).toMatchObject({ points: 75, worldPoints: { g1: 50, g2: 25 } });
    });

    it("records the base's home world on every fact it lands", () => {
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
        const c: Base = {
            ...base(),
            buildQueue: [
                {
                    id: "job",
                    startedAt: t0,
                    endsAt: at(50),
                    buildingId: "storehouse",
                    slot: 0,
                    targetLevel: 1,
                },
            ],
            events: [emptyProgress({ ...w, templateId: "growth" })],
        };
        expect(settle(sprint, c, at(400)).events[0].worldPoints).toEqual({ g1: 1 });
    });
});
