import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    DomainError,
    foundColony,
    parseContentPack,
    settle,
    startUpgrade,
    type Clock,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const pack = parseContentPack({
    resources: load("resources.json"),
    buildings: load("buildings.json"),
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

const fresh = (clock: FakeClock) => foundColony(pack, { id: "c1", accountId: "a1" }, clock.now());

describe("content pack", () => {
    it("rejects unknown resource references", () => {
        expect(
            code(() =>
                parseContentPack({
                    resources: [{ id: "a", baseStorage: 1 }],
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
                        { id: "a", baseStorage: 1 },
                        { id: "a", baseStorage: 1 },
                    ],
                    buildings: [],
                })
            )
        ).toBe("INVALID_CONTENT_PACK");
    });
});

describe("colony rules", () => {
    it("founds with starting resources and building levels", () => {
        const c = fresh(new FakeClock());
        expect(c.resources).toEqual({ alpha: 500, beta: 200 });
        expect(c.buildings).toEqual({
            "alpha-producer": 1,
            storehouse: 0,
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

    it("deducts cost, rejects a busy queue, and completes on read", () => {
        const clock = new FakeClock();
        let c = startUpgrade(pack, fresh(clock), "alpha-producer", clock.now());
        expect(c.resources).toEqual({ alpha: 400, beta: 150 });
        expect(code(() => startUpgrade(pack, c, "storehouse", clock.now()))).toBe("QUEUE_BUSY");

        clock.advance(120); // done at 60s: 60s at 0.1/s + 60s at 0.2/s = 18
        const s = settle(pack, c, clock.now());
        expect(s.buildings["alpha-producer"]).toBe(2);
        expect(s.buildQueue).toBeNull();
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
                    "storehouse",
                    clock.now()
                )
            )
        ).toBe("INSUFFICIENT_RESOURCES");
        expect(code(() => startUpgrade(pack, c, "missing", clock.now()))).toBe("UNKNOWN_BUILDING");
        expect(
            code(() =>
                startUpgrade(
                    pack,
                    { ...c, buildings: { ...c.buildings, storehouse: 1 } },
                    "storehouse",
                    clock.now()
                )
            )
        ).toBe("MAX_LEVEL_REACHED");
    });

    it("raises the cap when storage is built", () => {
        const clock = new FakeClock();
        const c = startUpgrade(pack, fresh(clock), "storehouse", clock.now());
        clock.advance(100_000);
        expect(settle(pack, c, clock.now()).resources.alpha).toBe(2000);
    });
});

const withRequires = (requires: unknown) => () =>
    parseContentPack({
        resources: [{ id: "a", baseStorage: 1 }],
        buildings: [{ id: "b", levels: [{ buildSeconds: 1 }, { buildSeconds: 1, requires }] }],
    });

describe("prerequisites", () => {
    it("blocks an upgrade until the required level is settled", () => {
        const clock = new FakeClock();
        const rich = { ...fresh(clock), resources: { alpha: 1000, beta: 1000 } };
        const lvl2 = { ...rich, buildings: { ...rich.buildings, "alpha-producer": 2 } };
        expect(code(() => startUpgrade(pack, lvl2, "alpha-producer", clock.now()))).toBe(
            "PREREQUISITE_NOT_MET"
        );
        const queued = startUpgrade(pack, lvl2, "storehouse", clock.now());
        // Still building: queued levels don't count.
        expect(
            code(() =>
                startUpgrade(pack, { ...queued, buildQueue: null }, "alpha-producer", clock.now())
            )
        ).toBe("PREREQUISITE_NOT_MET");
        clock.advance(120);
        const c = startUpgrade(pack, queued, "alpha-producer", clock.now());
        expect(c.buildQueue?.targetLevel).toBe(3);
    });

    it("rejects unknown and self-referencing requirements", () => {
        expect(code(withRequires([{ buildingId: "nope", level: 1 }]))).toBe("INVALID_CONTENT_PACK");
        expect(code(withRequires([{ buildingId: "b", level: 2 }]))).toBe("INVALID_CONTENT_PACK");
        expect(code(withRequires([{ buildingId: "b", level: 1 }]))).toBeUndefined();
    });
});
