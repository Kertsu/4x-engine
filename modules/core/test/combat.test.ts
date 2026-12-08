import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { DomainError, parseContentPack, resolveCombat } from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const pack = parseContentPack({
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
});

const code = (fn: () => unknown): string => {
    try {
        fn();
        return "none";
    } catch (e) {
        return e instanceof DomainError ? e.code : "other";
    }
};

describe("resolveCombat", () => {
    it("ends an even fight in a draw with equal losses", () => {
        const r = resolveCombat(pack, { "unit-a": 10 }, { "unit-a": 10 });
        expect(r.winner).toBe("draw");
        expect(r.attackerLosses).toEqual(r.defenderLosses);
    });

    it("lets an overwhelming army win with light losses", () => {
        const r = resolveCombat(pack, { "unit-a": 100 }, { "unit-a": 5 });
        expect(r.winner).toBe("attacker");
        expect(r.defenderLosses).toEqual({ "unit-a": 5 });
        expect(r.attackerLosses["unit-a"]).toBeLessThanOrEqual(4);
        expect(r.rounds).toBe(1);
    });

    it("spreads losses over mixed unit types and honours def", () => {
        const r = resolveCombat(pack, { "unit-a": 20 }, { "unit-a": 10, "unit-b": 10 });
        expect(r.winner).toBe("defender");
        expect(r.attackerLosses).toEqual({ "unit-a": 20 });
        // unit-b is tougher and has def, so it loses fewer than unit-a.
        expect(r.defenderLosses["unit-b"]).toBeLessThan(r.defenderLosses["unit-a"]);
    });

    it("handles empty armies", () => {
        expect(resolveCombat(pack, {}, {})).toEqual({
            winner: "draw",
            rounds: 0,
            attackerLosses: {},
            defenderLosses: {},
        });
        const r = resolveCombat(pack, { "unit-a": 3 }, { "unit-b": 0 });
        expect(r.winner).toBe("attacker");
        expect(r.attackerLosses).toEqual({ "unit-a": 0 });
        expect(resolveCombat(pack, {}, { "unit-a": 1 }).winner).toBe("defender");
    });

    it("is deterministic", () => {
        const army = { "unit-a": 17, "unit-b": 4 };
        expect(resolveCombat(pack, army, { "unit-b": 9 })).toEqual(
            resolveCombat(pack, army, { "unit-b": 9 })
        );
    });

    it("rejects units without stats and bad counts", () => {
        const bare = parseContentPack({
            resources: load("resources.json"),
            buildings: load("buildings.json"),
            units: [{ id: "x", trainSeconds: 1, trainedIn: "storehouse" }],
        });
        expect(code(() => resolveCombat(bare, { x: 1 }, {}))).toBe("UNIT_CANNOT_FIGHT");
        expect(code(() => resolveCombat(pack, { nope: 1 }, {}))).toBe("UNIT_CANNOT_FIGHT");
        expect(code(() => resolveCombat(pack, { "unit-a": 1.5 }, {}))).toBe("INVALID_COUNT");
    });
});
