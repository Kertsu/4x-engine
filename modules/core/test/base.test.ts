import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    DomainError,
    foundBase,
    grantsFor,
    parseContentPack,
    settle,
    startTraining,
    startUpgrade,
    type Clock,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const pack = parseContentPack({
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
});

class FakeClock implements Clock {
    constructor(private t = Date.parse("2026-01-01T00:00:00Z")) {}
    now() {
        return new Date(this.t);
    }
    advance(seconds: number) {
        this.t += seconds * 1000;
    }
}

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

const fresh = (clock: FakeClock) =>
    foundBase(pack, { id: "c1", accountId: "a1", homeWorldId: "world" }, clock.now());

describe("content pack", () => {
    it("rejects unknown resource references", () => {
        expect(
            code(() =>
                parseContentPack({
                    resources: [{ id: "a", defaultStorage: 1 }],
                    buildings: [{ id: "b", levels: [{ buildSeconds: 1, cost: { nope: 1 } }] }],
                })
            )
        ).toBe("INVALID_CONTENT_PACK");
    });
    it("rejects duplicate ids", () => {
        expect(
            code(() =>
                parseContentPack({
                    resources: [
                        { id: "a", defaultStorage: 1 },
                        { id: "a", defaultStorage: 1 },
                    ],
                    buildings: [],
                })
            )
        ).toBe("INVALID_CONTENT_PACK");
    });

    it.each([
        { stat: "atk", percent: 10, class: "unknown" },
        { stat: "atk", percent: 10, when: "training" },
        { stat: "atk", percent: "10" },
    ])("rejects an invalid building modifier: %j", (modifier) => {
        expect(
            code(() =>
                parseContentPack({
                    resources: [{ id: "alpha", defaultStorage: 1 }],
                    buildings: [
                        {
                            id: "hall",
                            levels: [{ buildSeconds: 1, modifiers: [modifier] }],
                        },
                    ],
                })
            )
        ).toBe("INVALID_CONTENT_PACK");
    });
});

describe("base rules", () => {
    it("founds with starting resources and building levels", () => {
        const c = fresh(new FakeClock());
        expect(c.resources).toEqual({ alpha: 500, beta: 200 });
        expect(c.buildings).toEqual({
            "alpha-producer": [1],
            storehouse: [0],
            processor: [0],
            hospital: [0],
        });
    });

    it("produces lazily and caps at storage", () => {
        const clock = new FakeClock();
        const c = fresh(clock);
        clock.advance(600); // 360/h = 0.1/s → +60
        expect(settle(pack, c, clock.now()).resources.alpha).toBeCloseTo(560);
        clock.advance(100_000);
        expect(settle(pack, c, clock.now()).resources.alpha).toBe(1000);
    });

    it("uses positive production to pay debt before filling storage", () => {
        const clock = new FakeClock();
        const base = { ...fresh(clock), resources: { alpha: 0, beta: 200 }, debt: { alpha: 30 } };

        clock.advance(200);
        const owing = settle(pack, base, clock.now());
        expect(owing.resources.alpha).toBe(0);
        expect(owing.debt).toEqual({ alpha: 10 });

        clock.advance(200);
        const repaid = settle(pack, owing, clock.now());
        expect(repaid.resources.alpha).toBe(10);
        expect(repaid.debt).toEqual({});

        clock.advance(10_500);
        expect(settle(pack, base, clock.now()).resources.alpha).toBe(1000);
    });

    it("deducts cost, rejects a busy queue, and completes on read", () => {
        const clock = new FakeClock();
        let c = startUpgrade(
            pack,
            fresh(clock),
            { id: "job", buildingId: "alpha-producer" },
            clock.now()
        );
        expect(c.resources).toEqual({ alpha: 400, beta: 150 });
        expect(
            code(() => startUpgrade(pack, c, { id: "job", buildingId: "storehouse" }, clock.now()))
        ).toBe("QUEUE_BUSY");

        clock.advance(120); // done at 60s: 60s at 0.1/s + 60s at 0.2/s = 18
        const s = settle(pack, c, clock.now());
        expect(s.buildings["alpha-producer"]).toEqual([2]);
        expect(s.buildQueue).toEqual([]);
        expect(s.resources.alpha).toBeCloseTo(418);
    });

    it("rejects insufficient resources, unknown buildings and max level", () => {
        const clock = new FakeClock();
        const c = fresh(clock);
        expect(
            code(() =>
                startUpgrade(
                    pack,
                    { ...c, resources: { alpha: 0, beta: 0 } },
                    { id: "job", buildingId: "storehouse" },
                    clock.now()
                )
            )
        ).toBe("INSUFFICIENT_RESOURCES");
        expect(
            code(() => startUpgrade(pack, c, { id: "job", buildingId: "missing" }, clock.now()))
        ).toBe("UNKNOWN_BUILDING");
        expect(
            code(() =>
                startUpgrade(
                    pack,
                    { ...c, buildings: { ...c.buildings, storehouse: [1] } },
                    { id: "job", buildingId: "storehouse" },
                    clock.now()
                )
            )
        ).toBe("MAX_LEVEL_REACHED");
    });

    it("raises the cap when storage is built", () => {
        const clock = new FakeClock();
        const c = startUpgrade(
            pack,
            fresh(clock),
            { id: "job", buildingId: "storehouse" },
            clock.now()
        );
        clock.advance(100_000);
        expect(settle(pack, c, clock.now()).resources.alpha).toBe(2000);
    });
});

const withRequires = (requires: unknown) => () =>
    parseContentPack({
        resources: [{ id: "a", defaultStorage: 1 }],
        buildings: [{ id: "b", levels: [{ buildSeconds: 1 }, { buildSeconds: 1, requires }] }],
    });

describe("prerequisites", () => {
    it("blocks an upgrade until the required level is settled", () => {
        const clock = new FakeClock();
        const rich = { ...fresh(clock), resources: { alpha: 1000, beta: 1000 } };
        const lvl2 = { ...rich, buildings: { ...rich.buildings, "alpha-producer": [2] } };
        expect(
            code(() =>
                startUpgrade(pack, lvl2, { id: "job", buildingId: "alpha-producer" }, clock.now())
            )
        ).toBe("PREREQUISITE_NOT_MET");
        const queued = startUpgrade(
            pack,
            lvl2,
            { id: "job", buildingId: "storehouse" },
            clock.now()
        );
        // Still building: queued levels don't count.
        expect(
            code(() =>
                startUpgrade(
                    pack,
                    { ...queued, buildQueue: [] },
                    { id: "job", buildingId: "alpha-producer" },
                    clock.now()
                )
            )
        ).toBe("PREREQUISITE_NOT_MET");
        clock.advance(120);
        const c = startUpgrade(
            pack,
            queued,
            { id: "job", buildingId: "alpha-producer" },
            clock.now()
        );
        expect(c.buildQueue.at(-1)?.targetLevel).toBe(3);
    });

    it("rejects unknown and self-referencing requirements", () => {
        expect(code(withRequires([{ buildingId: "nope", level: 1 }]))).toBe("INVALID_CONTENT_PACK");
        expect(code(withRequires([{ buildingId: "b", level: 2 }]))).toBe("INVALID_CONTENT_PACK");
        expect(code(withRequires([{ buildingId: "b", level: 1 }]))).toBeUndefined();
    });
});

describe("processing", () => {
    // alpha-producer 1: +0.1 alpha/s. processor: -0.3 alpha/s, +0.2 beta/s. Net alpha -0.2/s.
    it("switches rates when a build completes mid-read and stops when the input runs out", () => {
        const clock = new FakeClock();
        const c = startUpgrade(
            pack,
            fresh(clock),
            { id: "job", buildingId: "processor" },
            clock.now()
        );
        expect(c.resources).toEqual({ alpha: 400, beta: 200 });

        clock.advance(60); // build done: alpha 406, beta 200
        clock.advance(1000); // processing: alpha 206, beta 400
        const mid = settle(pack, c, clock.now());
        expect(mid.resources.alpha).toBeCloseTo(206, 9);
        expect(mid.resources.beta).toBeCloseTo(400, 9);

        // alpha empties 2030s after completion (beta 606), then only the producer runs.
        clock.advance(1030 + 100);
        const s = settle(pack, c, clock.now());
        expect(s.resources.alpha).toBeCloseTo(10, 9);
        expect(s.resources.beta).toBeCloseTo(606, 9);
    });

    it("never leaves an input negative", () => {
        const clock = new FakeClock();
        const c = {
            ...fresh(clock),
            resources: { alpha: 0.1, beta: 0 },
            buildings: { "alpha-producer": [0], storehouse: [0], processor: [1] },
        };
        clock.advance(3600);
        const s = settle(pack, c, clock.now());
        expect(s.resources.alpha).toBe(0);
        expect(s.resources.beta).toBeCloseTo(0.1 / 1.5, 9);
    });

    it("stops consuming once every output is capped", () => {
        const clock = new FakeClock();
        const c = {
            ...fresh(clock),
            resources: { alpha: 1000, beta: 990 },
            buildings: { "alpha-producer": [1], storehouse: [0], processor: [1] },
        };
        clock.advance(100); // beta caps after 50s (alpha 990), then alpha refills at 0.1/s
        const s = settle(pack, c, clock.now());
        expect(s.resources.beta).toBe(1000);
        expect(s.resources.alpha).toBeCloseTo(995, 9);
    });
});

// unit-a: 50 alpha + 20 beta, 30s each, trained in storehouse. unit-b also needs processor 1.
const withStorehouse = (clock: FakeClock) => {
    const c = fresh(clock);
    return { ...c, buildings: { ...c.buildings, storehouse: [1] } };
};

describe("training", () => {
    it("deducts count × cost, rejects a busy queue and completes on read", () => {
        const clock = new FakeClock();
        const c = startTraining(
            pack,
            withStorehouse(clock),
            { id: "job", unitId: "unit-a", count: 3 },
            clock.now()
        );
        expect(c.resources).toEqual({ alpha: 350, beta: 140 });
        expect(c.trainingQueue[0]?.endsAt.getTime()).toBe(clock.now().getTime() + 90_000);
        expect(
            code(() =>
                startTraining(pack, c, { id: "job", unitId: "unit-a", count: 1 }, clock.now())
            )
        ).toBe("TRAINING_BUSY");
        // The build queue is separate.
        expect(
            startUpgrade(pack, c, { id: "job", buildingId: "alpha-producer" }, clock.now())
                .buildQueue
        ).toHaveLength(1);

        clock.advance(89);
        expect(settle(pack, c, clock.now()).units).toEqual({});
        clock.advance(1);
        const s = settle(pack, c, clock.now());
        expect(s.units).toEqual({ "unit-a": 3 });
        expect(s.trainingQueue).toEqual([]);
        expect(
            startTraining(pack, s, { id: "job", unitId: "unit-a", count: 1 }, clock.now())
                .trainingQueue[0]?.count
        ).toBe(1);
    });

    it("rejects unknown units, bad counts, missing buildings, capacity, prerequisites and cost", () => {
        const clock = new FakeClock();
        const c = withStorehouse(clock);
        const now = clock.now();
        expect(
            code(() => startTraining(pack, c, { id: "job", unitId: "missing", count: 1 }, now))
        ).toBe("UNKNOWN_UNIT");
        expect(
            code(() => startTraining(pack, c, { id: "job", unitId: "unit-a", count: 0 }, now))
        ).toBe("INVALID_COUNT");
        expect(
            code(() =>
                startTraining(pack, fresh(clock), { id: "job", unitId: "unit-a", count: 1 }, now)
            )
        ).toBe("TRAINING_BUILDING_NOT_BUILT");
        // storehouse level 1 has trainCapacity 5.
        expect(
            code(() => startTraining(pack, c, { id: "job", unitId: "unit-a", count: 6 }, now))
        ).toBe("TRAINING_CAPACITY_EXCEEDED");
        expect(
            startTraining(pack, c, { id: "job", unitId: "unit-a", count: 5 }, now).trainingQueue[0]
                ?.count
        ).toBe(5);
        expect(
            code(() => startTraining(pack, c, { id: "job", unitId: "unit-b", count: 1 }, now))
        ).toBe("PREREQUISITE_NOT_MET");
        const ready = { ...c, buildings: { ...c.buildings, processor: [1] } };
        expect(
            startTraining(pack, ready, { id: "job", unitId: "unit-b", count: 1 }, now).resources
                .beta
        ).toBe(100);
        expect(
            code(() => startTraining(pack, ready, { id: "job", unitId: "unit-b", count: 3 }, now))
        ).toBe("INSUFFICIENT_RESOURCES");
    });

    it("applies a build and a training job finishing in the same read in time order", () => {
        for (const count of [1, 3]) {
            // count 1 finishes at 30s (before the build at 60s); count 3 at 90s (after it).
            const clock = new FakeClock();
            let c = startTraining(
                pack,
                withStorehouse(clock),
                { id: "job", unitId: "unit-a", count },
                clock.now()
            );
            c = startUpgrade(pack, c, { id: "job", buildingId: "alpha-producer" }, clock.now());
            const alpha = c.resources.alpha;
            clock.advance(120);
            const s = settle(pack, c, clock.now());
            expect(s.units).toEqual({ "unit-a": count });
            expect(s.buildings["alpha-producer"]).toEqual([2]);
            expect(s.buildQueue).toEqual([]);
            expect(s.trainingQueue).toEqual([]);
            // 60s at 0.1/s, then 60s at 0.2/s.
            expect(s.resources.alpha).toBeCloseTo(alpha + 18, 9);
        }
    });

    it("rejects units that reference unknown ids", () => {
        const requiredFiles = {
            resources: [{ id: "a", defaultStorage: 1 }],
            buildings: [{ id: "b", levels: [{ buildSeconds: 1 }] }],
        };
        const unit = { id: "u", trainSeconds: 1, trainedIn: "b" };
        const parse = (u: object) => () =>
            parseContentPack({ ...requiredFiles, units: [{ ...unit, ...u }] });
        expect(code(parse({}))).toBeUndefined();
        expect(code(parse({ trainedIn: "nope" }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({ trainCost: { nope: 1 } }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({ requires: [{ buildingId: "nope", level: 1 }] }))).toBe(
            "INVALID_CONTENT_PACK"
        );
        expect(parseContentPack(requiredFiles).units).toEqual([]);
    });
});

describe("queue limits", () => {
    const t0 = new Date("2026-01-01T00:00:00Z");
    const rich = (p = pack) => ({
        ...foundBase(p, { id: "c1", accountId: "a1", homeWorldId: "world" }, t0),
        resources: { alpha: 1000, beta: 1000 },
        buildings: { "alpha-producer": [1], processor: [1], storehouse: [1] },
    });

    it("default to one job per queue and come from grants", () => {
        expect(grantsFor(pack, rich())).toMatchObject({ buildQueues: 1, trainingQueues: 1 });
        const one = startUpgrade(pack, rich(), { id: "job", buildingId: "alpha-producer" }, t0);
        expect(
            code(() => startUpgrade(pack, one, { id: "job", buildingId: "storehouse" }, t0))
        ).toBe("QUEUE_BUSY");

        const two = parseContentPack({
            resources: load("resources.json"),
            buildings: load("buildings.json"),
            units: load("units.json"),
            base: { grants: { buildQueues: 2 } },
        });
        const noStore = {
            ...rich(two),
            buildings: { "alpha-producer": [1], processor: [1], storehouse: [0] },
        };
        const both = startUpgrade(
            two,
            startUpgrade(two, noStore, { id: "job", buildingId: "alpha-producer" }, t0),
            { id: "job", buildingId: "storehouse" },
            t0
        );
        expect(both.buildQueue.map((j) => j.buildingId)).toEqual(["alpha-producer", "storehouse"]);
        expect(
            code(() => startUpgrade(two, both, { id: "job", buildingId: "processor" }, t0))
        ).toBe("QUEUE_BUSY");
        const done = settle(two, both, new Date(t0.getTime() + 3600_000));
        expect(done.buildQueue).toEqual([]);
        expect(done.buildings).toMatchObject({ "alpha-producer": [2], storehouse: [1] });
    });

    it("add extra grant sources the caller passes", () => {
        expect(grantsFor(pack, rich(), [{ buildQueues: 2 }]).buildQueues).toBe(3);
    });

    it("refuse the same building twice at once", () => {
        const two = parseContentPack({
            resources: load("resources.json"),
            buildings: load("buildings.json"),
            base: { grants: { buildQueues: 2 } },
        });
        const once = startUpgrade(two, rich(two), { id: "job", buildingId: "alpha-producer" }, t0);
        expect(
            code(() => startUpgrade(two, once, { id: "job", buildingId: "alpha-producer" }, t0))
        ).toBe("ALREADY_QUEUED");
    });

    it("run one training queue per training building", () => {
        const other = { id: "unit-d", trainSeconds: 10, trainedIn: "processor" };
        const two = parseContentPack({
            resources: load("resources.json"),
            buildings: load("buildings.json"),
            units: [...load("units.json"), other],
        });
        const busy = startTraining(two, rich(two), { id: "job", unitId: "unit-a", count: 1 }, t0);
        expect(
            code(() => startTraining(two, busy, { id: "job", unitId: "unit-b", count: 1 }, t0))
        ).toBe("TRAINING_BUSY");
        const both = startTraining(two, busy, { id: "job", unitId: "unit-d", count: 1 }, t0);
        expect(both.trainingQueue.map((j) => j.unitId)).toEqual(["unit-a", "unit-d"]);
        expect(
            code(() => startTraining(two, both, { id: "job", unitId: "unit-d", count: 1 }, t0))
        ).toBe("TRAINING_BUSY");
    });
});
