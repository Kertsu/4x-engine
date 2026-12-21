import { describe, expect, it } from "vitest";

import {
    addSeconds,
    capsFor,
    currentBuildingLevels,
    economy,
    foundBase,
    grantsFor,
    helpBuildUpgrade,
    hospitalFor,
    landScout,
    parseContentPack,
    protectedFor,
    requestBuildHelp,
    settle,
    startAttack,
    startTraining,
    startUpgrade,
    type Base,
} from "../src/index.js";

const requires = [{ buildingId: "mine", level: 2 }];
const pack = parseContentPack({
    resources: [
        { id: "ore", defaultStorage: 100 },
        { id: "metal", defaultStorage: 100 },
    ],
    buildings: [
        {
            id: "mine",
            startingLevel: 1,
            levels: [
                {
                    buildSeconds: 0,
                    productionPerHour: { ore: 3600 },
                    storage: { ore: 10 },
                    protected: { ore: 5 },
                    grants: { marches: 1, marchSize: 5 },
                    modifiers: [{ stat: "atk", percent: 10 }],
                    hospital: { capacity: 3, woundedPercent: 20 },
                    trainCapacity: 1,
                    buildHelpBonusSeconds: 4,
                },
                {
                    buildSeconds: 60,
                    productionPerHour: { ore: 7200 },
                    storage: { ore: 20 },
                    protected: { ore: 7 },
                    grants: { marches: 2, marchSize: 9 },
                    modifiers: [{ stat: "atk", percent: 25 }],
                    hospital: { capacity: 4, woundedPercent: 30 },
                    trainCapacity: 2,
                    buildHelpBonusSeconds: 6,
                },
                { buildSeconds: 60 },
            ],
        },
        {
            id: "smelter",
            levels: [
                {
                    buildSeconds: 60,
                    consumptionPerHour: { ore: 3600 },
                    productionPerHour: { metal: 3600 },
                },
            ],
        },
        { id: "gated", levels: [{ buildSeconds: 60, requires }] },
    ],
    units: [
        {
            id: "unit",
            trainedIn: "mine",
            trainSeconds: 1,
            stats: { hp: 1, atk: 1, def: 1, speed: 1 },
        },
    ],
    base: { grants: { marches: 1 }, allianceBuildHelp: { secondsPerHelp: 10, maxHelpers: 1 } },
});
const now = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => addSeconds(now, seconds);
const founded = foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now);
const baseWith = (buildings: Base["buildings"]): Base => ({ ...founded, buildings });
/** Two built mines with an unbuilt slot between them. */
const twoMines = { mine: [1, 0, 2], smelter: [0] };
const buildGated = (mine: Array<number>) => () =>
    startUpgrade(pack, baseWith({ mine }), { id: "job", buildingId: "gated" }, now);
const trainUnits = (mine: Array<number>, count: number) => () =>
    startTraining(pack, baseWith({ mine }), { id: "job", unitId: "unit", count }, now);

describe("a base with several instances of a building", () => {
    it("is founded with one instance of each building at its starting level", () => {
        expect(founded.buildings).toEqual({ mine: [1], smelter: [0], gated: [0] });
    });

    it("counts every built instance once, in slot order, and an unbuilt one not at all", () => {
        const [first, second] = pack.buildings[0].levels;

        expect(currentBuildingLevels(pack, twoMines)).toEqual([first, second]);
        expect(currentBuildingLevels(pack, { mine: [0, 0] })).toEqual([]);
        expect(currentBuildingLevels(pack, { mine: [] })).toEqual([]);
        expect(currentBuildingLevels(pack, {})).toEqual([]);
    });

    it("sums production, storage, protection and grants, and adds the base's own share once", () => {
        expect(economy(pack, twoMines, {}).ratePerSecond).toEqual({ ore: 3, metal: 0 });
        expect(capsFor(pack, twoMines)).toEqual({ ore: 130, metal: 100 });
        expect(protectedFor(pack, twoMines)).toEqual({ ore: 12 });
        expect(grantsFor(pack, baseWith(twoMines))).toMatchObject({
            marches: 4,
            marchSize: 14,
            buildQueues: 1,
        });
        expect(hospitalFor(pack, baseWith(twoMines)).capacity).toBe(7);
    });

    it("sums combat modifiers", () => {
        const attacker = { ...baseWith(twoMines), units: { unit: 1 } };
        const target = { ...founded, id: "target", position: { x: 9, y: 9 } };

        const [march] = startAttack(
            pack,
            attacker,
            { id: "march", target },
            { unit: 1 },
            now
        ).marches;

        expect(march.modifiers).toMatchObject([
            { stat: "atk", percent: 10 },
            { stat: "atk", percent: 25 },
        ]);
    });

    it("adds the build help bonus of each instance", () => {
        const target = { buildingId: "smelter", targetLevel: 1 };
        const building = startUpgrade(
            pack,
            baseWith(twoMines),
            { id: "job", buildingId: target.buildingId },
            now
        );
        const request = { requestId: "request", requesterMembershipId: "membership" };
        const requested = requestBuildHelp(pack, building, target, request, now).base;
        const helped = helpBuildUpgrade(pack, requested, "request", "helper", now);

        // 60 seconds less 10 for the help, 4 for the first mine and 6 for the second.
        expect(helped.buildQueue[0].endsAt).toEqual(at(40));
    });

    it("runs and stops each instance on its own", () => {
        const buildings = { mine: [1, 0], smelter: [1, 1] };
        const rates = (ore: number, metal = 0) =>
            economy(pack, buildings, { ore, metal }).ratePerSecond;

        expect(rates(50)).toEqual({ ore: -1, metal: 2 });
        // One mine feeds one smelter, so the other stops.
        expect(rates(0)).toEqual({ ore: 0, metal: 1 });
        // Neither runs once the metal store is full.
        expect(rates(50, 100)).toEqual({ ore: 1, metal: 0 });

        const started = { ...baseWith(buildings), resources: { ore: 10, metal: 0 } };
        // Both smelters for 10 seconds, until the ore is gone, then one for 20.
        expect(settle(pack, started, at(30)).resources).toEqual({ ore: 0, metal: 40 });
    });

    it("meets a requirement with any one instance", () => {
        expect(buildGated([1, 2])).not.toThrow();
        expect(buildGated([3, 0])).not.toThrow();
        expect(buildGated([1, 1])).toThrow(
            expect.objectContaining({ code: "PREREQUISITE_NOT_MET" })
        );
    });

    it("trains in any built instance", () => {
        expect(trainUnits([0, 1], 1)).not.toThrow();
        for (const unbuilt of [[0, 0], []]) {
            expect(trainUnits(unbuilt, 1)).toThrow(
                expect.objectContaining({ code: "TRAINING_BUILDING_NOT_BUILT" })
            );
        }
    });

    it("trains as many per job as its built instances together allow", () => {
        expect(trainUnits([1, 2], 3)).not.toThrow();
        expect(trainUnits([1, 2], 4)).toThrow(
            expect.objectContaining({ code: "TRAINING_CAPACITY_EXCEEDED" })
        );
    });

    it("upgrades the first instance and leaves the others and the loaded base alone", () => {
        const base = baseWith(twoMines);
        const building = startUpgrade(pack, base, { id: "job", buildingId: "mine" }, now);
        expect(building.buildQueue).toMatchObject([{ buildingId: "mine", targetLevel: 2 }]);

        const done = settle(pack, building, at(60));
        expect(done.buildings).toEqual({ mine: [2, 0, 2], smelter: [0] });
        expect(base.buildings).toEqual({ mine: [1, 0, 2], smelter: [0] });
    });

    it("builds a building the base was saved without", () => {
        const building = startUpgrade(
            pack,
            baseWith({ mine: [1] }),
            { id: "job", buildingId: "smelter" },
            now
        );

        expect(settle(pack, building, at(60)).buildings).toEqual({ mine: [1], smelter: [1] });
    });

    it("shows a scout the level of every instance", () => {
        const scout = {
            id: "scout",
            senderBaseId: "sender",
            targetBaseId: founded.id,
            startedAt: now,
            arrivesAt: now,
            returnsAt: now,
            recalledAt: null,
        };
        const inputs = { allied: () => false, senderScoutDetail: 3 };

        expect(landScout(pack, baseWith(twoMines), scout, inputs)?.result).toMatchObject({
            intel: { level: 3, buildings: twoMines },
        });
    });
});
