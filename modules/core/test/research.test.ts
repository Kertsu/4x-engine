import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    DomainError,
    foundColony,
    grantsFor,
    parseContentPack,
    settle,
    startResearch,
    startTraining,
    startUpgrade,
    type Colony,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    research: load("research.json"),
    map: { ...load("map.json"), colonySize: 1 },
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

/** Rich, with a storehouse, so research-a can start. */
const ready = (id = "c1", extra: Partial<Colony> = {}): Colony => ({
    ...foundColony(pack, { id, accountId: id }, t0),
    resources: { alpha: 1000, beta: 1000 },
    buildings: { "alpha-producer": 1, processor: 0, storehouse: 1 },
    ...extra,
});

const withResearch = (research: unknown) => () => parseContentPack({ ...files, research });

const level = (l: object) => [{ id: "r", levels: [{ researchSeconds: 1, ...l }] }];

describe("research in the pack", () => {
    it("defaults to none and accepts the fixture", () => {
        expect(parseContentPack({ ...files, research: undefined }).research).toEqual([]);
        expect(pack.research.map((r) => r.id)).toEqual(["research-a", "research-b"]);
    });
    it("rejects bad references", () => {
        for (const bad of [
            level({ cost: { nope: 1 } }),
            level({ requires: [{ buildingId: "nope", level: 1 }] }),
            level({ requires: [{ researchId: "nope", level: 1 }] }),
            level({ requires: [{ researchId: "r", level: 1 }] }),
            level({ grants: { nope: 1 } }),
            [...level({}), ...level({})],
        ]) {
            expect(code(withResearch(bad))).toBe("INVALID_CONTENT_PACK");
        }
    });
});

describe("research", () => {
    it("enforces requires, completes lazily and grants", () => {
        const bare = ready("c1", {
            buildings: { "alpha-producer": 1, processor: 0, storehouse: 0 },
        });
        expect(code(() => startResearch(pack, bare, "research-a", t0))).toBe(
            "PREREQUISITE_NOT_MET"
        );
        expect(code(() => startResearch(pack, ready(), "nope", t0))).toBe("UNKNOWN_RESEARCH");
        expect(code(() => startResearch(pack, ready(), "research-b", t0))).toBe(
            "PREREQUISITE_NOT_MET"
        );

        const started = startResearch(pack, ready(), "research-a", t0);
        expect(started.resources.alpha).toBe(900);
        expect(started.researchQueue).toMatchObject([{ researchId: "research-a", targetLevel: 1 }]);
        expect(grantsFor(pack, started).marches).toBe(1);

        expect(settle(pack, started, at(59)).research).toEqual({});
        const done = settle(pack, started, at(60));
        expect(done.research).toEqual({ "research-a": 1 });
        expect(done.researchQueue).toEqual([]);
        expect(done.reports).toEqual([]);
        expect(grantsFor(pack, done).marches).toBe(2);
        // research-b needs research-a 1, which is now settled.
        expect(startResearch(pack, done, "research-b", at(60)).researchQueue).toHaveLength(1);
    });

    it("takes its queue limit from grants and runs N jobs when granted N", () => {
        const c = startResearch(
            pack,
            ready("c1", { research: { "research-a": 1 } }),
            "research-a",
            t0
        );
        expect(grantsFor(pack, c).researchQueues).toBe(1);
        expect(code(() => startResearch(pack, c, "research-b", t0))).toBe("RESEARCH_BUSY");

        // research-a 2 grants a second research queue.
        const two = ready("c1", { research: { "research-a": 2 } });
        expect(grantsFor(pack, two).researchQueues).toBe(2);
        const both = startResearch(
            pack,
            startResearch(pack, two, "research-b", t0),
            "research-a",
            t0
        );
        expect(both.researchQueue.map((j) => j.researchId)).toEqual(["research-b", "research-a"]);
        expect(code(() => startResearch(pack, both, "research-a", t0))).toBe("RESEARCH_BUSY");
    });

    it("refuses to queue the same building or research twice", () => {
        const c = ready("c1", { research: { "research-a": 2 } });
        const once = startResearch(pack, c, "research-a", t0);
        expect(code(() => startResearch(pack, once, "research-a", t0))).toBe("ALREADY_QUEUED");
        const b = ready("c1", { research: { "research-a": 1, "research-b": 1 } });
        const building = startUpgrade(pack, b, "alpha-producer", t0);
        expect(code(() => startUpgrade(pack, building, "alpha-producer", t0))).toBe(
            "ALREADY_QUEUED"
        );
    });

    it("lets build and training queues grow with grants too", () => {
        const one = startUpgrade(pack, ready(), "alpha-producer", t0);
        expect(code(() => startUpgrade(pack, one, "processor", t0))).toBe("QUEUE_BUSY");
        const granted = { ...one, research: { "research-a": 1, "research-b": 1 } };
        const two = startUpgrade(pack, granted, "processor", t0);
        expect(two.buildQueue).toHaveLength(2);
        const trained = startTraining(
            pack,
            startTraining(pack, two, "unit-a", 1, t0),
            "unit-a",
            1,
            t0
        );
        expect(trained.trainingQueue).toHaveLength(2);
        expect(code(() => startTraining(pack, trained, "unit-a", 1, t0))).toBe("TRAINING_BUSY");
        const settled = settle(pack, trained, at(3600));
        expect(settled.buildQueue).toEqual([]);
        expect(settled.trainingQueue).toEqual([]);
        expect(settled.units["unit-a"]).toBe(2);
        expect(settled.buildings).toMatchObject({ "alpha-producer": 2, processor: 1 });
    });
});
