import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    ANALYTICS_KINDS,
    FACT_EXPORTS,
    FACT_KINDS,
    factEvent,
    foundBase,
    isAnalyticsKind,
    parseContentPack,
    recordFact,
    settle,
    type Base,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const pack = parseContentPack({
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
    roles: load("roles.json"),
    map: load("map.json"),
});

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
const base: Base = foundBase(pack, { id: "base", accountId: "account", homeWorldId: "home" }, t0);
/** A training fact of `count` units at `count` seconds. */
const trainedFact = (count: number) => ({
    kind: "unit.trained",
    occurredAt: at(count),
    allianceId: null,
    worldId: "home",
    attributes: { unitId: "unit-a", count },
});

describe("the catalogue", () => {
    it("has every fact kind with its exported attributes, and the lifecycle kinds", () => {
        const exportsByKind: Record<string, Record<string, string>> = FACT_EXPORTS;
        for (const [kind, attributes] of Object.entries(FACT_KINDS)) {
            const exports = exportsByKind[kind];
            expect(Object.keys(exports).toSorted(), kind).toEqual(
                Object.keys(attributes).toSorted()
            );
            expect(ANALYTICS_KINDS[kind], kind).toEqual(
                Object.fromEntries(
                    Object.entries(attributes).filter(([name]) => exports[name] === "export")
                )
            );
        }
        expect(Object.keys(ANALYTICS_KINDS).toSorted()).toEqual(
            [...Object.keys(FACT_KINDS), "account.created", "base.founded"].toSorted()
        );
        expect([isAnalyticsKind("base.founded"), isAnalyticsKind("toString")]).toEqual([
            true,
            false,
        ]);
    });

    it("exports no name or tag a player wrote", () => {
        expect(ANALYTICS_KINDS["base.renamed"]).toEqual({});
        expect(ANALYTICS_KINDS["alliance.tagChanged"]).toEqual({});
    });
});

describe("factEvent", () => {
    it("lets out only the attributes the catalogue exports", () => {
        const event = factEvent(base, {
            kind: "base.renamed",
            occurredAt: at(5),
            allianceId: "alliance",
            worldId: "home",
            attributes: { oldName: "Old", newName: "New" },
        });

        expect(event).toEqual({
            kind: "base.renamed",
            occurredAt: at(5),
            accountId: "account",
            baseId: "base",
            worldId: "home",
            allianceId: "alliance",
            attributes: {},
        });
    });

    it("drops an attribute the catalogue doesn't name, and a kind it doesn't know", () => {
        const fact = {
            kind: "unit.trained",
            occurredAt: at(5),
            allianceId: null,
            worldId: "home",
            attributes: { unitId: "unit-a", count: 2, secret: "x" },
        };

        expect(factEvent(base, fact)?.attributes).toEqual({ unitId: "unit-a", count: 2 });
        expect(factEvent(base, { ...fact, kind: "unit.bought" })).toBeNull();
    });
});

describe("the base's facts for analytics", () => {
    const building: Base = {
        ...base,
        buildQueue: [
            {
                id: "build",
                startedAt: t0,
                endsAt: at(60),
                buildingId: "alpha-producer",
                slot: 0,
                targetLevel: 2,
            },
        ],
        memberships: [
            { baseId: "base", allianceId: "then", joinedAt: at(-10), leftAt: at(100) },
            { baseId: "base", allianceId: "now", joinedAt: at(110), leftAt: null },
        ],
    };

    it("keeps each fact a settle records, with its alliance then and the home world", () => {
        const settled = settle(pack, building, at(200));

        expect(settled.analytics).toEqual([
            {
                kind: "building.upgraded",
                occurredAt: at(60),
                allianceId: "then",
                worldId: "home",
                attributes: { buildingId: "alpha-producer", slot: 0, level: 2 },
            },
        ]);
    });

    it("records the same facts again from the same saved state, and none twice", () => {
        const read = settle(pack, building, at(150));
        const saved = settle(pack, building, at(200));

        expect(read.analytics).toEqual(saved.analytics);
        expect(settle(pack, saved, at(300)).analytics).toEqual(saved.analytics);
    });

    it("keeps facts in the order they are recorded", () => {
        const recorded = [1, 2, 3].reduce(
            (current, count) => recordFact(pack, current, trainedFact(count)),
            base
        );

        expect(recorded.analytics.map(({ attributes }) => attributes.count)).toEqual([1, 2, 3]);
        expect(base.analytics).toEqual([]);
    });
});
