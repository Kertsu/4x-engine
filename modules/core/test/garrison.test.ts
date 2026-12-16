import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    DomainError,
    formationsAt,
    foundBase,
    garrison,
    parseContentPack,
    setFormation,
    startMarch,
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
    map: load("map.json"),
    // Two march slots, so two formations.
    base: { grants: { marches: 2 } },
});
const t0 = new Date("2026-01-01T00:00:00Z");
const withUnits = (units: Record<string, number>): Base => ({
    ...foundBase(pack, { id: "c1", accountId: "a1", homeWorldId: "world" }, t0),
    units,
});

const code = (fn: () => unknown) => {
    try {
        fn();
    } catch (e) {
        if (e instanceof DomainError) {
            return e.code;
        }
        throw e;
    }
    return undefined;
};

describe("garrison", () => {
    it("has one empty, non-defending formation per march slot", () => {
        expect(formationsAt(pack, withUnits({}), t0)).toEqual([
            { army: {}, defends: false },
            { army: {}, defends: false },
        ]);
        expect(garrison(pack, withUnits({ "unit-a": 5 }), t0)).toEqual({});
    });

    it("defends with units at home in ticked slots only, each unit counted once", () => {
        let c = withUnits({ "unit-a": 5, "unit-c": 2 });
        c = setFormation(pack, c, 0, { army: { "unit-a": 3 }, defends: true }, t0);
        c = setFormation(pack, c, 1, { army: { "unit-a": 4, "unit-c": 2 }, defends: false }, t0);
        expect(garrison(pack, c, t0)).toEqual({ "unit-a": 3 });
        c = setFormation(pack, c, 1, { army: { "unit-a": 4, "unit-c": 2 }, defends: true }, t0);
        // Slot 0 takes 3 unit-a, so slot 1 gets the 2 left.
        expect(garrison(pack, c, t0)).toEqual({ "unit-a": 5, "unit-c": 2 });
    });

    it("leaves out units that are away on a march", () => {
        let c = withUnits({ "unit-a": 5 });
        c = setFormation(pack, c, 0, { army: { "unit-a": 5 }, defends: true }, t0);
        c = startMarch(pack, c, { id: "m1", spawnId: "spawn-1" }, { "unit-a": 4 }, t0);
        expect(garrison(pack, c, t0)).toEqual({ "unit-a": 1 });
    });

    it("rejects unknown slots and bad line-ups", () => {
        const c = withUnits({});
        const set = (slot: number, army: Record<string, number>) => () =>
            setFormation(pack, c, slot, { army, defends: true }, t0);
        expect(code(set(2, {}))).toBe("UNKNOWN_FORMATION");
        expect(code(set(-1, {}))).toBe("UNKNOWN_FORMATION");
        expect(code(set(0, { nope: 1 }))).toBe("UNKNOWN_UNIT");
        expect(code(set(0, { "unit-a": 0 }))).toBe("INVALID_COUNT");
        // A line-up may name more units than the base has.
        expect(set(0, { "unit-a": 99 })().formations[0].army).toEqual({ "unit-a": 99 });
    });
});
