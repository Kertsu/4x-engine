import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    DomainError,
    foundColony,
    parseContentPack,
    settle,
    startMarch,
    startUpgrade,
    startResearch,
    startTraining,
    useItem,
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
    items: load("items.json"),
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

/** Rich, with a storehouse (caps 1000 + 1000), and some items. */
const ready = (extra: Partial<Colony> = {}): Colony => ({
    ...foundColony(pack, { id: "c1", accountId: "a1" }, t0),
    resources: { alpha: 1000, beta: 1000 },
    buildings: { "alpha-producer": 1, processor: 0, storehouse: 1 },
    ...extra,
});

const withItems = (items: unknown) => () => parseContentPack({ ...files, items });

describe("items in the pack", () => {
    it("defaults to none and accepts the fixture", () => {
        expect(
            parseContentPack({ ...files, items: undefined, encounters: undefined, map: undefined })
                .items
        ).toEqual([]);
        expect(pack.items.map((i) => i.id)).toContain("crate-alpha");
    });
    it("rejects unknown effects, bad references and duplicates", () => {
        for (const bad of [
            [{ id: "x", effect: { type: "teleport" } }],
            [{ id: "x", effect: { type: "resources", amounts: { nope: 1 } } }],
            [...files.items, files.items[0]],
        ]) {
            expect(code(withItems(bad))).toBe("INVALID_CONTENT_PACK");
        }
        // An encounter reward must name an existing item.
        expect(code(withItems([]))).toBe("INVALID_CONTENT_PACK");
    });
});

describe("using items", () => {
    it("adds a resource item's amounts up to the caps and spends one", () => {
        const c = ready({ resources: { alpha: 1900, beta: 0 }, items: { "crate-alpha": 2 } });
        const used = useItem(pack, c, "crate-alpha", t0);
        expect(used.resources.alpha).toBe(2000);
        expect(used.items["crate-alpha"]).toBe(1);
    });
    it("uses several at once, spending every one asked for", () => {
        const c = ready({ resources: { alpha: 0, beta: 0 }, items: { "crate-alpha": 20 } });
        const used = useItem(pack, c, "crate-alpha", t0, { count: 3 });
        expect(used.resources.alpha).toBe(600);
        expect(used.items["crate-alpha"]).toBe(17);
        // Past the cap the rest is lost, but every item is still spent.
        expect(useItem(pack, c, "crate-alpha", t0, { count: 20 }).items["crate-alpha"]).toBe(0);
        expect(code(() => useItem(pack, c, "crate-alpha", t0, { count: 21 }))).toBe(
            "INSUFFICIENT_ITEMS"
        );
        expect(code(() => useItem(pack, c, "crate-alpha", t0, { count: 0 }))).toBe("INVALID_COUNT");
    });
    it("refuses unknown items and items the colony doesn't have", () => {
        expect(code(() => useItem(pack, ready(), "nope", t0))).toBe("UNKNOWN_ITEM");
        expect(code(() => useItem(pack, ready(), "crate-alpha", t0))).toBe("INSUFFICIENT_ITEMS");
        const none = ready({ items: { "crate-alpha": 0, "speedup-1m": 1 } });
        expect(code(() => useItem(pack, none, "crate-alpha", t0))).toBe("INSUFFICIENT_ITEMS");
    });
    it("brings a won march's items home", () => {
        const c = ready({ units: { "unit-a": 3 }, position: { x: 10, y: 4 } });
        const sent = startMarch(pack, c, { id: "m1", spawnId: "spawn-1" }, { "unit-a": 3 }, t0);
        expect(settle(pack, sent, at(119)).items).toEqual({});
        expect(settle(pack, sent, at(120)).items).toEqual({ "crate-alpha": 1, "speedup-1m": 1 });
    });
});

/** A 60 s alpha-producer build, started at t0. */
const building = () =>
    startUpgrade(
        pack,
        ready({ items: { "speedup-1m": 2, "speedup-build-1h": 1 } }),
        "alpha-producer",
        t0
    );

describe("speed-ups", () => {
    it("shortens a job, which then completes lazily", () => {
        const c = building();
        expect(c.buildQueue[0].endsAt).toEqual(at(60));
        const sped = useItem(pack, c, "speedup-1m", at(10), {
            target: { queue: "build", index: 0 },
        });
        expect(sped.items["speedup-1m"]).toBe(1);
        // 60 s sooner than 60 s is now, so it is done at once.
        expect(sped.buildQueue).toEqual([]);
        expect(sped.buildings["alpha-producer"]).toBe(2);

        // 5 × 30 s of training ends at 150 s; 60 s sooner is 90 s, picked up lazily.
        const long = startTraining(pack, c, "unit-a", 5, t0);
        const shorter = useItem(pack, long, "speedup-1m", t0, {
            target: { queue: "training", index: 0 },
        });
        expect(shorter.trainingQueue[0].endsAt).toEqual(at(90));
        expect(settle(pack, shorter, at(89)).units["unit-a"]).toBeUndefined();
        expect(settle(pack, shorter, at(90)).units["unit-a"]).toBe(5);
    });
    it("uses several at once, spending all of them even past the end", () => {
        // 5 × 30 s of training ends at 150 s; two 60 s speed-ups make it 30 s.
        const c = startTraining(pack, building(), "unit-a", 5, t0);
        const two = useItem(pack, c, "speedup-1m", t0, {
            count: 2,
            target: { queue: "training", index: 0 },
        });
        expect(two.trainingQueue[0].endsAt).toEqual(at(30));
        expect(two.items["speedup-1m"]).toBe(0);
        const rich = { ...c, items: { "speedup-1m": 300 } };
        const all = useItem(pack, rich, "speedup-1m", t0, {
            count: 300,
            target: { queue: "training", index: 0 },
        });
        expect(all.items["speedup-1m"]).toBe(0);
        expect(all.units["unit-a"]).toBe(5);
    });
    it("never ends a job before now, and finishes it on the next settle", () => {
        const c = building();
        const sped = useItem(pack, c, "speedup-build-1h", at(30), {
            target: { queue: "build", index: 0 },
        });
        expect(sped.buildQueue).toEqual([]);
        expect(sped.resourcesAt).toEqual(at(30));
        expect(sped.buildings["alpha-producer"]).toBe(2);
    });
    it("needs a running job in its queue", () => {
        const c = building();
        for (const target of [
            undefined,
            { queue: "build" as const, index: 1 },
            { queue: "training" as const, index: 0 },
        ]) {
            expect(code(() => useItem(pack, c, "speedup-1m", t0, { target }))).toBe(
                "INVALID_TARGET"
            );
        }
        const research = startResearch(pack, c, "research-a", t0);
        const wrong = { queue: "research" as const, index: 0 };
        expect(code(() => useItem(pack, research, "speedup-build-1h", t0, { target: wrong }))).toBe(
            "INVALID_TARGET"
        );
    });
});
