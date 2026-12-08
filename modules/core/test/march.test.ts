import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    DomainError,
    foundColony,
    grantsFor,
    KEPT_RETURNED_MARCHES,
    parseContentPack,
    resolveCombat,
    settle,
    startMarch,
    marchPhase,
    type Colony,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
};
const pack = parseContentPack(files);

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

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const withUnits = (units: Record<string, number>) => ({
    ...foundColony(pack, { id: "c1", accountId: "a1" }, t0),
    units,
});

const parse =
    (level: object, enc: object = {}) =>
    () =>
        parseContentPack({
            ...files,
            encounters: [
                {
                    id: "e",
                    travelSeconds: 10,
                    levels: [{ army: { "unit-a": 1 }, ...level }],
                    ...enc,
                },
            ],
        });

describe("encounters in the pack", () => {
    it("accepts a valid encounter and defaults to none", () => {
        expect(code(parse({ reward: { alpha: 5 } }))).toBeUndefined();
        expect(parseContentPack({ ...files, encounters: undefined }).encounters).toEqual([]);
    });
    it("rejects bad references and values", () => {
        expect(code(parse({ army: { nope: 1 } }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({ army: {} }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({ army: { "unit-a": 0 } }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({ reward: { nope: 1 } }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({}, { travelSeconds: 0 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({}, { levels: [] }))).toBe("INVALID_CONTENT_PACK");
        const statless = { id: "x", trainSeconds: 1, trainedIn: "storehouse" };
        expect(
            code(() =>
                parseContentPack({
                    ...files,
                    units: [...files.units, statless],
                    encounters: [{ id: "e", travelSeconds: 1, levels: [{ army: { x: 1 } }] }],
                })
            )
        ).toBe("INVALID_CONTENT_PACK");
        expect(
            code(() =>
                parseContentPack({
                    ...files,
                    encounters: [...files.encounters, files.encounters[0]],
                })
            )
        ).toBe("INVALID_CONTENT_PACK");
    });
});

let nextId = 0;
const march = (
    c: Colony,
    level: number,
    army: Record<string, number>,
    now: Date,
    encounterId = "encounter-a"
) => startMarch(pack, c, { id: `m${++nextId}`, encounterId, level }, army, now);
const marchWith = (p: typeof pack, c: Colony, army: Record<string, number>) =>
    startMarch(p, c, { id: `m${++nextId}`, encounterId: "encounter-a", level: 1 }, army, t0);

describe("marches", () => {
    it("takes units out, fights on arrival and brings survivors and the reward home", () => {
        const sent = march(withUnits({ "unit-a": 7 }), 1, { "unit-a": 5 }, t0);
        expect(sent.units["unit-a"]).toBe(2);
        expect(marchPhase(sent.marches[0], at(59))).toBe("outbound");

        const out = settle(pack, sent, at(59));
        expect(out.marches[0].result).toBeNull();

        const fought = settle(pack, sent, at(60));
        expect(marchPhase(fought.marches[0], at(60))).toBe("returning");
        const expected = resolveCombat(pack, { "unit-a": 5 }, { "unit-a": 2 });
        expect(expected.winner).toBe("attacker");
        expect(fought.marches[0].result).toEqual(expected);
        expect(fought.units["unit-a"]).toBe(2);

        const home = settle(pack, fought, at(120));
        expect(marchPhase(home.marches[0], at(120))).toBe("done");
        expect(home.marches[0].returned).toBe(true);
        expect(home.units["unit-a"]).toBe(2 + 5 - expected.attackerLosses["unit-a"]);
        const alpha = settle(pack, withUnits({}), at(120)).resources.alpha;
        expect(home.resources.alpha).toBeCloseTo(alpha + 300, 9);

        // Settling again changes nothing march-related, and the slot frees up.
        expect(settle(pack, home, at(500)).units).toEqual(home.units);
        expect(code(() => march(home, 1, { "unit-a": 1 }, at(120)))).toBeUndefined();
    });

    it("gives no reward on a loss and keeps losses permanent", () => {
        const home = settle(
            pack,
            march(withUnits({ "unit-a": 1 }), 3, { "unit-a": 1 }, t0),
            at(600)
        );
        expect(home.marches[0].result!.winner).toBe("defender");
        expect(home.units["unit-a"]).toBe(0);
        const alpha = settle(pack, withUnits({}), at(600)).resources.alpha;
        expect(home.resources.alpha).toBeCloseTo(alpha, 9);
    });

    it("caps the reward at storage", () => {
        const c = { ...withUnits({ "unit-a": 5 }), resources: { alpha: 900, beta: 950 } };
        const home = settle(pack, march(c, 1, { "unit-a": 5 }, t0), at(120));
        expect(home.resources.beta).toBe(1000);
        expect(home.resources.alpha).toBe(1000);
    });

    it("limits marches out at once by grants and settles several in time order", () => {
        const c = withUnits({ "unit-a": 10 });
        expect(grantsFor(pack, c.buildings).marches).toBe(1);
        const one = march(c, 1, { "unit-a": 5 }, t0);
        expect(code(() => march(one, 1, { "unit-a": 1 }, t0))).toBe("MARCH_LIMIT_REACHED");

        // alpha-producer level 3 grants 2 more: 1 base + 2.
        const big = { ...c, buildings: { ...c.buildings, "alpha-producer": 3 } };
        expect(grantsFor(pack, big.buildings).marches).toBe(3);
        const a = march(big, 1, { "unit-a": 4 }, t0);
        const b = march(a, 1, { "unit-a": 3 }, at(30));
        const three = march(b, 1, { "unit-a": 3 }, at(40));
        expect(three.units["unit-a"]).toBe(0);
        expect(code(() => march(three, 1, { "unit-a": 1 }, at(40)))).toBe("MARCH_LIMIT_REACHED");

        // One read past every return settles all three.
        const home = settle(pack, three, at(200));
        expect(home.marches.map((m) => m.returned)).toEqual([true, true, true]);
        const lost = home.marches.reduce((n, m) => n + m.result!.attackerLosses["unit-a"], 0);
        expect(home.units["unit-a"]).toBe(10 - lost);
    });

    it("keeps only the last few returned marches as reports", () => {
        let c = withUnits({ "unit-a": 100 });
        for (let i = 0; i < KEPT_RETURNED_MARCHES + 3; i++) {
            c = march(c, 1, { "unit-a": 5 }, at(i * 200));
        }
        expect(c.marches).toHaveLength(KEPT_RETURNED_MARCHES);
        expect(c.marches.at(-1)!.returned).toBe(false);
    });

    it("rejects grants the engine doesn't know", () => {
        expect(code(() => parseContentPack({ ...files, colony: { grants: { nope: 1 } } }))).toBe(
            "INVALID_CONTENT_PACK"
        );
        expect(parseContentPack({ ...files, colony: { grants: { marches: 4 } } }).colony).toEqual({
            grants: { marches: 4 },
        });
    });

    it("rejects bad requests", () => {
        const c = withUnits({ "unit-a": 2 });
        const send = (encounterId: string, level: number, army: Record<string, number>) => () =>
            march(c, level, army, t0, encounterId);
        expect(code(send("nope", 1, { "unit-a": 1 }))).toBe("UNKNOWN_ENCOUNTER");
        expect(code(send("encounter-a", 0, { "unit-a": 1 }))).toBe("INVALID_LEVEL");
        expect(code(send("encounter-a", 4, { "unit-a": 1 }))).toBe("INVALID_LEVEL");
        expect(code(send("encounter-a", 1.5, { "unit-a": 1 }))).toBe("INVALID_LEVEL");
        expect(code(send("encounter-a", 1, {}))).toBe("INVALID_COUNT");
        expect(code(send("encounter-a", 1, { "unit-a": 0 }))).toBe("INVALID_COUNT");
        expect(code(send("encounter-a", 1, { "unit-a": 1.5 }))).toBe("INVALID_COUNT");
        expect(code(send("encounter-a", 1, { nope: 1 }))).toBe("UNKNOWN_UNIT");
        expect(code(send("encounter-a", 1, { "unit-a": 3 }))).toBe("INSUFFICIENT_UNITS");
        const withStatless = parseContentPack({
            ...files,
            units: [...files.units, { id: "x", trainSeconds: 1, trainedIn: "storehouse" }],
        });
        expect(
            code(() =>
                startMarch(
                    withStatless,
                    withUnits({ x: 1 }),
                    { id: "s", encounterId: "encounter-a", level: 1 },
                    { x: 1 },
                    t0
                )
            )
        ).toBe("UNIT_CANNOT_FIGHT");
    });

    describe("march size", () => {
        it("has no cap when no source sets marchSize", () => {
            const c = withUnits({ "unit-a": 10 });
            expect(grantsFor(pack, c.buildings).marchSize).toBeNull();
            expect(marchWith(pack, c, { "unit-a": 10 }).units["unit-a"]).toBe(0);
        });

        it("caps from the colony base: at the cap passes, one over is rejected", () => {
            const capped = parseContentPack({
                ...files,
                colony: { grants: { marches: 1, marchSize: 4 } },
            });
            const c = withUnits({ "unit-a": 5, "unit-c": 1 });
            expect(grantsFor(capped, c.buildings)).toEqual({ marches: 1, marchSize: 4 });
            expect(marchWith(capped, c, { "unit-a": 3, "unit-c": 1 }).units["unit-a"]).toBe(2);
            expect(code(() => marchWith(capped, c, { "unit-a": 4, "unit-c": 1 }))).toBe(
                "MARCH_SIZE_EXCEEDED"
            );
        });

        it("adds building grants to the base", () => {
            // storehouse level 1 grants marchSize 3 in the fixture.
            const capped = parseContentPack({
                ...files,
                colony: { grants: { marches: 1, marchSize: 2 } },
            });
            const base = withUnits({ "unit-a": 6 });
            const c = { ...base, buildings: { ...base.buildings, storehouse: 1 } };
            expect(grantsFor(pack, c.buildings).marchSize).toBe(3);
            expect(grantsFor(capped, c.buildings).marchSize).toBe(5);
            expect(marchWith(capped, c, { "unit-a": 5 }).units["unit-a"]).toBe(1);
            expect(code(() => marchWith(capped, c, { "unit-a": 6 }))).toBe("MARCH_SIZE_EXCEEDED");
        });
    });
});
