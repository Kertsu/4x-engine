import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    addSeconds,
    admitWounded,
    foundBase,
    hospitalFor,
    parseContentPack,
    resolveCombat,
    startMarch,
    type Base,
} from "../src/index.js";
import { settleWithHunts as settle } from "./spawn-landings.js";

const now = new Date("2026-01-01T00:00:00Z");

const pack = parseContentPack({
    resources: [{ id: "ore", defaultStorage: 100 }],
    buildings: [
        {
            id: "hospital-a",
            levels: [
                { buildSeconds: 0, hospital: { capacity: 10, woundedPercent: 20 } },
                { buildSeconds: 0, hospital: { capacity: 15, woundedPercent: 35 } },
                { buildSeconds: 0 },
            ],
            slots: [{}, {}, {}],
        },
        {
            id: "hospital-b",
            levels: [{ buildSeconds: 0, hospital: { capacity: 4, woundedPercent: 70 } }],
        },
        {
            id: "clinic",
            levels: [{ buildSeconds: 0, effects: [{ type: "hospitalCapacity", percent: 25 }] }],
        },
    ],
});
const founded = foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now);
const baseWith = (buildings: Base["buildings"]): Base => ({ ...founded, buildings });
const hospital = (buildings: Base["buildings"]) => hospitalFor(pack, baseWith(buildings));

describe("hospitals with several slots", () => {
    it("sums the capacity of the built slots and takes the highest slot's percent", () => {
        expect(hospital({ "hospital-a": [1, 0, 0] })).toEqual({ capacity: 10, woundedPercent: 20 });
        expect(hospital({ "hospital-a": [1, 1, 1] })).toEqual({ capacity: 30, woundedPercent: 20 });
        expect(hospital({ "hospital-a": [1, 0, 2] })).toEqual({ capacity: 25, woundedPercent: 35 });
        // A slot whose level has no hospital adds nothing, and an unbuilt one neither.
        expect(hospital({ "hospital-a": [3, 2, 0] })).toEqual({ capacity: 15, woundedPercent: 35 });
        expect(hospital({ "hospital-a": [3, 0, 0] })).toEqual({ capacity: 0, woundedPercent: 0 });
        expect(hospital({ "hospital-a": [0, 0, 0] })).toEqual({ capacity: 0, woundedPercent: 0 });
    });

    it("adds up different hospital buildings, capped at 100 percent", () => {
        expect(hospital({ "hospital-a": [1, 1, 0], "hospital-b": [1] })).toEqual({
            capacity: 24,
            woundedPercent: 90,
        });
        expect(hospital({ "hospital-a": [1, 2, 2], "hospital-b": [1] })).toEqual({
            capacity: 44,
            woundedPercent: 100,
        });
    });

    it("scales the summed capacity of every slot by the effects once", () => {
        // floor((10 + 15 + 4) × 1.25) = 36; scaling each slot first would give 12 + 18 + 5 = 35.
        expect(hospital({ "hospital-a": [1, 2, 0], "hospital-b": [1], clinic: [1] }).capacity).toBe(
            36
        );
    });

    it("wounds a share of the losses by the highest slot, and the rest die", () => {
        const base = baseWith({ "hospital-a": [1, 1, 1] });
        const { base: admitted, admitted: wounded } = admitWounded(pack, base, { "unit-a": 10 });

        // 20 % of 10, not 60 %.
        expect(wounded).toEqual({ "unit-a": 2 });
        expect(admitted.wounded).toEqual({ "unit-a": 2 });
    });
});

const woundedOf = (base: Base) => base.wounded["unit-a"] ?? 0;
const reportOf = (base: Base) => base.reports.find(({ id }) => id === "march")?.payload;

describe("a fight's wounded with hospital slots", () => {
    const dir = new URL("../../../content/fixture/", import.meta.url);
    const load = (file: string) => JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    const fixture = parseContentPack({
        resources: load("resources.json"),
        buildings: [
            ...load("buildings.json").filter((b: { id: string }) => b.id !== "hospital"),
            {
                id: "hospital",
                startingLevel: 1,
                levels: [
                    { buildSeconds: 0, hospital: { capacity: 100, woundedPercent: 25 } },
                    { buildSeconds: 1, hospital: { capacity: 100, woundedPercent: 75 } },
                ],
                slots: [{}, {}],
            },
        ],
        units: load("units.json"),
        encounters: load("encounters.json"),
        items: load("items.json"),
        map: { ...load("map.json"), baseSize: 1 },
    });
    const army = { "unit-a": 6 };
    const lost = resolveCombat(fixture, army, { "unit-a": 5 }).attackerLosses["unit-a"];
    /** A base with both hospital slots at level 1, whose slot 1 reaches level 2 at `upgradedAt`. */
    const marching = (upgradedAt: Date) => {
        const home: Base = {
            ...foundBase(fixture, { id: "home", accountId: "home", homeWorldId: "world" }, now),
            position: { x: 10, y: 4 },
            units: army,
            buildQueue: [
                {
                    id: "build",
                    buildingId: "hospital",
                    slot: 1,
                    targetLevel: 2,
                    startedAt: now,
                    endsAt: upgradedAt,
                },
            ],
        };
        home.buildings = { ...home.buildings, hospital: [1, 1] };
        return startMarch(fixture, home, { id: "march", spawnId: "spawn-2" }, army, now);
    };
    const returnsAt = marching(now).marches[0].returnsAt;
    /** The survivors are home, `wounded` of the losses are in the hospital, the rest died. */
    const expectAccounted = (base: Base, wounded: number) => {
        expect(base.units["unit-a"] ?? 0).toBe(army["unit-a"] - lost);
        expect(woundedOf(base)).toBe(wounded);
        expect(wounded).toBeLessThanOrEqual(lost);
    };

    it("uses the hospital as it is at the return, however late it is read", () => {
        expect(lost).toBeGreaterThan(3);

        // The upgrade lands after the return: the two level-1 slots give 25 %, not 50 %.
        const after = marching(addSeconds(returnsAt, 1));
        const early = settle(fixture, after, returnsAt);
        const late = settle(fixture, after, addSeconds(returnsAt, 1000));
        expect(late.buildings.hospital).toEqual([1, 2]);
        expectAccounted(early, Math.floor(lost / 4));
        expectAccounted(late, Math.floor(lost / 4));
        expect(reportOf(late)).toEqual(reportOf(early));

        // The upgrade lands before the return: the highest slot's 75 %.
        const before = settle(fixture, marching(addSeconds(returnsAt, -1)), returnsAt);
        expectAccounted(before, Math.floor((lost * 3) / 4));
        expect(reportOf(before)).toMatchObject({
            wounded: { "unit-a": Math.floor((lost * 3) / 4) },
        });
    });
});
