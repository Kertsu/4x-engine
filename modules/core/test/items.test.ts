import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    arrivalOf,
    DomainError,
    grantsFor,
    perkGrants,
    replaySpawn,
    foundBase,
    parseContentPack,
    settle,
    startMarch,
    startUpgrade,
    startResearch,
    startTraining,
    useItem,
    type Base,
    type MarchResult,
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
    map: { ...load("map.json"), baseSize: 1 },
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
const ready = (extra: Partial<Base> = {}): Base => ({
    ...foundBase(pack, { id: "c1", accountId: "a1", homeWorldId: "world" }, t0),
    resources: { alpha: 1000, beta: 1000 },
    buildings: { "alpha-producer": [1], processor: [0], storehouse: [1] },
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
            [{ id: "x", effect: { type: "perk", seconds: 60 } }],
            [{ id: "x", effect: { type: "perk", seconds: 60, grants: { nope: 1 } } }],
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
        const used = useItem(pack, c, "crate-alpha", t0).base;
        expect(used.resources.alpha).toBe(2000);
        expect(used.items["crate-alpha"]).toBe(1);
    });
    it("uses several at once, spending every one asked for", () => {
        const c = ready({ resources: { alpha: 0, beta: 0 }, items: { "crate-alpha": 20 } });
        const used = useItem(pack, c, "crate-alpha", t0, { count: 3 }).base;
        expect(used.resources.alpha).toBe(600);
        expect(used.items["crate-alpha"]).toBe(17);
        // Past the cap the rest is lost, but every item is still spent.
        expect(useItem(pack, c, "crate-alpha", t0, { count: 20 }).base.items["crate-alpha"]).toBe(
            0
        );
        expect(code(() => useItem(pack, c, "crate-alpha", t0, { count: 21 }))).toBe(
            "INSUFFICIENT_ITEMS"
        );
        expect(code(() => useItem(pack, c, "crate-alpha", t0, { count: 0 }))).toBe("INVALID_COUNT");
    });
    it("refuses unknown items and items the base doesn't have", () => {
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
        { id: "job", buildingId: "alpha-producer" },
        t0
    );

describe("speed-ups", () => {
    it("shortens a job, which then completes lazily", () => {
        const c = building();
        expect(c.buildQueue[0].endsAt).toEqual(at(60));
        const sped = useItem(pack, c, "speedup-1m", at(10), {
            target: { queue: "build", jobId: "job" },
        }).base;
        expect(sped.items["speedup-1m"]).toBe(1);
        // 60 s sooner than 60 s is now, so it is done at once.
        expect(sped.buildQueue).toEqual([]);
        expect(sped.buildings["alpha-producer"]).toEqual([2]);

        // 5 × 30 s of training ends at 150 s; 60 s sooner is 90 s, picked up lazily.
        const long = startTraining(pack, c, { id: "job", unitId: "unit-a", count: 5 }, t0);
        const shorter = useItem(pack, long, "speedup-1m", t0, {
            target: { queue: "training", jobId: "job" },
        }).base;
        expect(shorter.trainingQueue[0].endsAt).toEqual(at(90));
        expect(settle(pack, shorter, at(89)).units["unit-a"]).toBeUndefined();
        expect(settle(pack, shorter, at(90)).units["unit-a"]).toBe(5);
    });
    it("uses several at once, spending all of them even past the end", () => {
        // 5 × 30 s of training ends at 150 s; two 60 s speed-ups make it 30 s.
        const c = startTraining(pack, building(), { id: "job", unitId: "unit-a", count: 5 }, t0);
        const two = useItem(pack, c, "speedup-1m", t0, {
            count: 2,
            target: { queue: "training", jobId: "job" },
        }).base;
        expect(two.trainingQueue[0].endsAt).toEqual(at(30));
        expect(two.items["speedup-1m"]).toBe(0);
        const rich = { ...c, items: { "speedup-1m": 300 } };
        const all = useItem(pack, rich, "speedup-1m", t0, {
            count: 300,
            target: { queue: "training", jobId: "job" },
        }).base;
        expect(all.items["speedup-1m"]).toBe(0);
        expect(all.units["unit-a"]).toBe(5);
    });
    it("never ends a job before now, and finishes it on the next settle", () => {
        const c = building();
        const sped = useItem(pack, c, "speedup-build-1h", at(30), {
            target: { queue: "build", jobId: "job" },
        }).base;
        expect(sped.buildQueue).toEqual([]);
        expect(sped.resourcesAt).toEqual(at(30));
        expect(sped.buildings["alpha-producer"]).toEqual([2]);
    });
    it("needs a running job in its queue", () => {
        const c = building();
        for (const target of [
            undefined,
            { queue: "build" as const, jobId: "gone" },
            { queue: "training" as const, jobId: "job" },
        ]) {
            expect(code(() => useItem(pack, c, "speedup-1m", t0, { target }))).toBe(
                "INVALID_TARGET"
            );
        }
        const research = startResearch(pack, c, { id: "job", researchId: "research-a" }, t0);
        const wrong = { queue: "research" as const, jobId: "job" };
        expect(code(() => useItem(pack, research, "speedup-build-1h", t0, { target: wrong }))).toBe(
            "INVALID_TARGET"
        );
    });
    it("refuses a job that has ended instead of taking the one that moved up", () => {
        const job = { unitId: "unit-a", count: 5, startedAt: t0 };
        const c = ready({
            items: { "speedup-1m": 1 },
            trainingQueue: [
                { ...job, id: "first", endsAt: at(30) },
                { ...job, id: "second", endsAt: at(600) },
            ],
        });
        const use = (jobId: string) => () =>
            useItem(pack, c, "speedup-1m", at(40), { target: { queue: "training", jobId } });

        expect(code(use("first"))).toBe("INVALID_TARGET");
        expect(use("second")().base.trainingQueue).toMatchObject([
            { id: "second", endsAt: at(540) },
        ]);
    });
});

const h = (n: number) => at(n * 3600);

describe("perks", () => {
    it("raise a queue limit while active and expire lazily", () => {
        const c = ready({ items: { "builder-1h": 1 } });
        const one = startUpgrade(pack, c, { id: "job", buildingId: "alpha-producer" }, t0);
        expect(
            code(() => startUpgrade(pack, one, { id: "job", buildingId: "processor" }, t0))
        ).toBe("QUEUE_BUSY");

        const perked = useItem(pack, one, "builder-1h", t0).base;
        expect(perked.perks).toEqual([{ itemId: "builder-1h", startedAt: t0, endsAt: h(1) }]);
        expect(grantsFor(pack, perked, perkGrants(pack, perked, t0)).buildQueues).toBe(2);
        const two = startUpgrade(pack, perked, { id: "job", buildingId: "processor" }, t0);
        expect(two.buildQueue).toHaveLength(2);

        // Expired: ignored on read, dropped by the next settle, and the limit is back to 1.
        expect(perkGrants(pack, two, h(1))).toEqual([]);
        expect(settle(pack, two, at(3599)).perks).toHaveLength(1);
        expect(settle(pack, two, h(1)).perks).toEqual([]);
    });

    it("lets jobs started under a lost grant finish, but refuses new ones", () => {
        const c = ready({ items: { "builder-1h": 1 }, research: { "research-a": 2 } });
        const perked = useItem(pack, c, "builder-1h", t0).base;
        // storehouse level 2 doesn't exist, so queue two builds that outlast the perk instead.
        const slow = {
            ...pack,
            buildings: pack.buildings.map((b) => ({
                ...b,
                levels: b.levels.map((l) => ({ ...l, buildSeconds: 7200 })),
            })),
        };
        const two = startUpgrade(
            slow,
            startUpgrade(slow, perked, { id: "job", buildingId: "alpha-producer" }, t0),
            { id: "job", buildingId: "processor" },
            t0
        );
        const after = settle(slow, two, h(1.5));
        expect(after.buildQueue).toHaveLength(2);
        expect(
            code(() => startUpgrade(slow, after, { id: "job", buildingId: "storehouse" }, h(1.5)))
        ).toBe("QUEUE_BUSY");
        expect(settle(slow, after, h(2)).buildings).toMatchObject({
            "alpha-producer": [2],
            processor: [1],
        });
    });

    it("restart when re-used while active, by group, instead of stacking or extending", () => {
        const c = ready({ items: { "builder-8h": 2, "builder-1h": 1 } });
        // An 8-hour perk used at 04:00 ends at 12:00; used again at 09:00, it ends at 17:00.
        const first = useItem(pack, c, "builder-8h", h(4)).base;
        const again = useItem(pack, first, "builder-8h", h(9)).base;
        expect(again.perks).toEqual([{ itemId: "builder-8h", startedAt: h(9), endsAt: h(17) }]);
        expect(grantsFor(pack, again, perkGrants(pack, again, h(9))).buildQueues).toBe(2);
        // A smaller perk of the same group replaces it too.
        const smaller = useItem(pack, again, "builder-1h", h(10)).base;
        expect(smaller.perks).toEqual([{ itemId: "builder-1h", startedAt: h(10), endsAt: h(11) }]);
        expect(code(() => useItem(pack, again, "builder-8h", h(9), { count: 2 }))).toBe(
            "INVALID_COUNT"
        );
        // Perks of other groups are kept.
        const banner = useItem(
            pack,
            { ...smaller, items: { "war-banner": 1 } },
            "war-banner",
            h(10)
        ).base;
        expect(banner.perks.map((p) => p.itemId)).toEqual(["builder-1h", "war-banner"]);
    });
});

const winnerOf = (r: MarchResult | null | undefined) =>
    r?.outcome === "fought" ? r.winner : r?.outcome;

// 4 tiles from spawn-2 (5 × unit-a): 40 s each way.
const armed = (id: string, items: Record<string, number>) => {
    const c: Base = {
        ...ready({ units: { "unit-a": 3 }, items, position: { x: 14, y: 6 } }),
        id,
        accountId: id,
    };
    return items["war-banner"] ? useItem(pack, c, "war-banner", t0).base : c;
};
const send = (c: Base, marchId: string, now = t0) =>
    startMarch(pack, c, { id: marchId, spawnId: "spawn-2" }, { "unit-a": 3 }, now);

describe("perk modifiers in march combat", () => {
    it("are copied onto a march when it is sent", () => {
        const plain = send(armed("c1", {}), "m1");
        const strong = send(armed("c1", { "war-banner": 1 }), "m1");
        expect(plain.marches[0].modifiers).toEqual([]);
        expect(strong.marches[0].modifiers).toEqual([
            { stat: "atk", percent: 200, when: "attacking" },
            { stat: "hp", percent: 100 },
        ]);
        expect(winnerOf(settle(pack, plain, at(40)).marches[0].result)).toBe("defender");
        expect(winnerOf(settle(pack, strong, at(40)).marches[0].result)).toBe("attacker");
        // Sent after the perk expired: no modifiers.
        const late = send(armed("c1", { "war-banner": 1 }), "m2", at(600));
        expect(late.marches[0].modifiers).toEqual([]);
    });

    it("replay the same whichever base is read first", () => {
        const weak = send(armed("c1", {}), "m-weak");
        const strong = send(armed("c2", { "war-banner": 1 }), "m-strong", at(1));
        const arrivals = [arrivalOf(weak.marches[0]), arrivalOf(strong.marches[0])];
        const results = (order: Array<Base>) =>
            order.map((c) => {
                const s = settle(pack, c, at(200), { spawnArrivals: arrivals });
                return [s.id, winnerOf(s.marches[0].result)];
            });
        const ab = Object.fromEntries(results([weak, strong]));
        expect(ab).toEqual(Object.fromEntries(results([strong, weak])));
        expect(ab).toEqual({ c1: "defender", c2: "attacker" });
        expect(
            replaySpawn(pack, { worldId: "world", spawnId: "spawn-2" }, arrivals, at(200)).up
        ).toBe(false);
    });
});

const token = (l: object) => ({ ...l, itemCost: { "crate-alpha": 1 } });

describe("item costs", () => {
    const costly = parseContentPack({
        ...files,
        buildings: files.buildings.map((b: { levels: Array<object> }) => ({
            ...b,
            levels: b.levels.map(token),
        })),
        research: files.research.map((r: { levels: Array<object> }) => ({
            ...r,
            levels: r.levels.map(token),
        })),
        units: files.units.map(token),
    });

    it("are deducted with cost, and refused without enough items", () => {
        const c = ready({ items: { "crate-alpha": 3 } });
        const built = startUpgrade(costly, c, { id: "job", buildingId: "alpha-producer" }, t0);
        expect(built.items["crate-alpha"]).toBe(2);
        const researched = startResearch(
            costly,
            built,
            { id: "job", researchId: "research-a" },
            t0
        );
        expect(researched.items["crate-alpha"]).toBe(1);
        // Per unit, like trainCost.
        expect(
            code(() =>
                startTraining(costly, researched, { id: "job", unitId: "unit-a", count: 2 }, t0)
            )
        ).toBe("INSUFFICIENT_ITEMS");
        const trained = startTraining(
            costly,
            researched,
            { id: "job", unitId: "unit-a", count: 1 },
            t0
        );
        expect(trained.items["crate-alpha"]).toBe(0);
        expect(
            code(() => startUpgrade(costly, trained, { id: "job", buildingId: "processor" }, h(1)))
        ).toBe("INSUFFICIENT_ITEMS");
    });
    it("must name existing items", () => {
        const bad = [{ ...files.units[0], itemCost: { nope: 1 } }, ...files.units.slice(1)];
        expect(code(() => parseContentPack({ ...files, units: bad }))).toBe("INVALID_CONTENT_PACK");
    });
});

const pointsAfter = (base: Base) => base.events[0].points;

describe("the item.used fact", () => {
    const scoring = parseContentPack({
        ...files,
        events: [
            {
                id: "use-week",
                durationSeconds: 3600,
                rules: [
                    {
                        on: "item.used",
                        where: { itemId: "speedup-1m" },
                        points: { per: "count", points: 10 },
                    },
                    { on: "item.used", points: 1 },
                ],
            },
        ],
    });
    const window = {
        id: "w1",
        templateId: "use-week",
        startsAt: t0,
        endsAt: at(3600),
        createdAt: t0,
        worldIds: null,
    };
    const progress = {
        window,
        points: 0,
        claims: [],
        alliancePoints: {},
        worldPoints: {},
        delivered: false,
    };

    it("is recorded for every item used, with how many, and scores in an event", () => {
        const c = startUpgrade(
            scoring,
            ready({
                items: { "speedup-1m": 5, "crate-alpha": 1, "builder-1h": 1 },
                events: [progress],
            }),
            { id: "job", buildingId: "alpha-producer" },
            t0
        );

        const sped = useItem(scoring, c, "speedup-1m", at(10), {
            count: 3,
            target: { queue: "build", jobId: "job" },
        }).base;
        expect(pointsAfter(sped)).toBe(31);
        const opened = useItem(scoring, sped, "crate-alpha", at(20)).base;
        expect(pointsAfter(opened)).toBe(32);
        const perked = useItem(scoring, opened, "builder-1h", at(30)).base;
        expect(pointsAfter(perked)).toBe(33);
    });

    it("is not recorded when the item can't be used", () => {
        const c = ready({ items: { "speedup-1m": 1 }, events: [progress] });

        expect(code(() => useItem(scoring, c, "speedup-1m", at(10)))).toBe("INVALID_TARGET");
        expect(code(() => useItem(scoring, c, "speedup-1m", at(10), { count: 2 }))).toBe(
            "INSUFFICIENT_ITEMS"
        );
    });
});
