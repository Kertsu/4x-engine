import { describe, expect, it } from "vitest";

import {
    addSeconds,
    DomainError,
    foundBase,
    parseContentPack,
    settle,
    startTraining,
    type Base,
} from "../src/index.js";

const now = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => addSeconds(now, seconds);
const UPGRADE_SECONDS = 60;

const pack = parseContentPack({
    resources: [{ id: "ore", defaultStorage: 100 }],
    buildings: [
        {
            id: "barracks-a",
            levels: [
                { buildSeconds: UPGRADE_SECONDS, trainCapacity: 10 },
                { buildSeconds: UPGRADE_SECONDS, trainCapacity: 20 },
                // Its last level trains without a limit.
                { buildSeconds: UPGRADE_SECONDS },
            ],
            slots: [{}, {}, {}],
        },
        { id: "barracks-b", levels: [{ buildSeconds: 0, trainCapacity: 5 }] },
        {
            id: "barracks-c",
            levels: [{ buildSeconds: 0, trainCapacity: 7 }],
            slots: [{}, {}],
        },
    ],
    units: ["a", "b", "c"].map((type) => ({
        id: `unit-${type}`,
        trainedIn: `barracks-${type}`,
        trainSeconds: 1,
    })),
});
const founded = foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now);
const baseWith = (buildings: Base["buildings"]): Base => ({ ...founded, buildings });
const train = (base: Base, unitId: string, count: number, when = now) =>
    startTraining(pack, base, { id: crypto.randomUUID(), unitId, count }, when);
const refusal = (run: () => unknown) => {
    try {
        run();
    } catch (error) {
        if (error instanceof DomainError) {
            return error.code;
        }
        throw error;
    }
    return undefined;
};
const trainA = (barracks: Array<number>, count: number) => () =>
    train(baseWith({ "barracks-a": barracks }), "unit-a", count);

describe("training in a building with several slots", () => {
    it("holds as many per job as its built slots together, and none in an unbuilt one", () => {
        expect(trainA([1, 0, 0], 10)).not.toThrow();
        expect(refusal(trainA([1, 0, 0], 11))).toBe("TRAINING_CAPACITY_EXCEEDED");
        expect(trainA([0, 2, 0], 20)).not.toThrow();
        expect(trainA([1, 0, 2], 30)).not.toThrow();
        expect(refusal(trainA([1, 0, 2], 31))).toBe("TRAINING_CAPACITY_EXCEEDED");
        expect(trainA([2, 2, 2], 60)).not.toThrow();
        expect(refusal(trainA([2, 2, 2], 61))).toBe("TRAINING_CAPACITY_EXCEEDED");
        for (const unbuilt of [{ "barracks-a": [0, 0, 0] }, { "barracks-a": [] }, {}]) {
            expect(refusal(() => train(baseWith(unbuilt), "unit-a", 1))).toBe(
                "TRAINING_BUILDING_NOT_BUILT"
            );
        }
    });

    it("has no limit while any built slot's level has no trainCapacity", () => {
        expect(trainA([3, 0, 0], 1_000_000)).not.toThrow();
        expect(trainA([1, 3, 2], 1_000_000)).not.toThrow();
    });

    it("keeps each building type's capacity and queues apart", () => {
        let base = baseWith({ "barracks-a": [1, 1, 0], "barracks-b": [1], "barracks-c": [1, 1] });
        expect(refusal(() => train(base, "unit-b", 6))).toBe("TRAINING_CAPACITY_EXCEEDED");
        expect(refusal(() => train(base, "unit-c", 15))).toBe("TRAINING_CAPACITY_EXCEEDED");

        base = train(base, "unit-a", 20);
        base = train(base, "unit-b", 5);
        base = train(base, "unit-c", 14);
        expect(base.trainingQueue.map(({ unitId, count }) => [unitId, count])).toEqual([
            ["unit-a", 20],
            ["unit-b", 5],
            ["unit-c", 14],
        ]);
        // A second slot adds capacity, not a queue: each type still runs one job.
        for (const unitId of ["unit-a", "unit-b", "unit-c"]) {
            expect(refusal(() => train(base, unitId, 1))).toBe("TRAINING_BUSY");
        }
    });

    it("counts a slot finished by the start of a job, and leaves a started job alone", () => {
        const building = {
            ...baseWith({ "barracks-a": [1, 0, 0] }),
            buildQueue: [
                {
                    id: "build",
                    buildingId: "barracks-a",
                    slot: 1,
                    targetLevel: 1,
                    startedAt: now,
                    endsAt: at(UPGRADE_SECONDS),
                },
            ],
        };
        const early = at(UPGRADE_SECONDS - 1);
        expect(refusal(() => train(building, "unit-a", 20, early))).toBe(
            "TRAINING_CAPACITY_EXCEEDED"
        );

        const training = train(building, "unit-a", 10, early);
        const later = settle(pack, training, at(UPGRADE_SECONDS));
        expect(later.buildings["barracks-a"]).toEqual([1, 1, 0]);
        expect(later.trainingQueue).toMatchObject([{ unitId: "unit-a", count: 10 }]);

        const finished = train(building, "unit-a", 20, at(UPGRADE_SECONDS));
        expect(finished.trainingQueue).toMatchObject([{ unitId: "unit-a", count: 20 }]);
    });
});
