import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { parseContentPack } from "../src/index.js";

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
    map: { ...load("map.json"), colonySize: 1 },
};
const pack = parseContentPack(files);

/** Parses the fixture pack with one event whose only rule is `rule`. */
const withRule = (rule: object) => () =>
    parseContentPack({
        ...files,
        events: [{ id: "x", durationSeconds: 60, rules: [rule] }],
    });

describe("event templates", () => {
    it("validates rules against the fact kind's attributes at boot", () => {
        expect(withRule({ on: "unit.dreamed", points: 1 })).toThrow(
            'unknown fact kind "unit.dreamed"'
        );
        expect(withRule({ on: "resource.gathered", where: { colour: "red" }, points: 1 })).toThrow(
            '"colour" is not an attribute of resource.gathered'
        );
        expect(withRule({ on: "resource.gathered", where: { amount: "lots" }, points: 1 })).toThrow(
            "amount is a number"
        );
        expect(
            withRule({ on: "resource.gathered", where: { resourceId: { min: 1 } }, points: 1 })
        ).toThrow("resourceId is a string");
        expect(
            withRule({ on: "resource.gathered", points: { per: "resourceId", points: 1 } })
        ).toThrow("per must name a number attribute");
    });

    it("rejects unknown ids in requires and rewards, and tiers out of order", () => {
        expect(() =>
            parseContentPack({
                ...files,
                events: [
                    {
                        id: "x",
                        durationSeconds: 60,
                        requires: [{ buildingId: "nope", level: 1 }],
                        rules: [{ on: "resource.gathered", points: 1 }],
                        tiers: [
                            { points: 5, reward: { resources: { gold: 1 } } },
                            { points: 5, reward: { items: { "crate-alpha": 1 } } },
                        ],
                    },
                ],
            })
        ).toThrow(
            /unknown building "nope"[\s\S]*tier points must rise[\s\S]*unknown resource "gold"/
        );
    });

    it("defaults claimSeconds to 0 and node levels to 1", () => {
        expect(pack.events.find((e) => e.id === "storehouse-gathering")?.claimSeconds).toBe(0);
        expect(pack.map.nodes[0].level).toBe(1);
    });
});
