import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    DomainError,
    foundBase,
    grantsFor,
    KEPT_RETURNED_MARCHES,
    parseContentPack,
    resolveCombat,
    settle,
    startMarch,
    startUpgrade,
    marchPhase,
    placeBase,
    recallMarch,
    fileReport,
    arrivalOf,
    replaySpawn,
    travelSeconds,
    EDGE_BAND,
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
    items: load("items.json"),
    // 1 × 1 bases keep the exact travel times below; 2 × 2 has its own test.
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
// 6 tiles from spawn-1 at (10, 10): 60 s each way at the fixture's 10 s per tile.
const home0 = { x: 10, y: 4 };
const withUnits = (units: Record<string, number>, position = home0): Base => ({
    ...foundBase(pack, { id: "c1", accountId: "a1", homeWorldId: "world" }, t0),
    position,
    units,
});
const foughtResult = (r: MarchResult | null) => {
    if (r?.outcome !== "fought") {
        throw new Error(`expected a fight, got ${JSON.stringify(r)}`);
    }
    return r;
};

const parse =
    (level: object, enc: object = {}) =>
    () =>
        parseContentPack({
            ...files,
            map: undefined,
            encounters: [
                {
                    id: "e",
                    levels: [{ army: { "unit-a": 1 }, ...level }],
                    ...enc,
                },
            ],
        });

describe("encounters in the pack", () => {
    it("accepts a valid encounter and defaults to none", () => {
        expect(code(parse({ reward: { alpha: 5 } }))).toBeUndefined();
        expect(
            parseContentPack({ ...files, encounters: undefined, map: undefined }).encounters
        ).toEqual([]);
    });
    it("rejects bad references and values", () => {
        expect(code(parse({ army: { nope: 1 } }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({ army: {} }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({ army: { "unit-a": 0 } }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({ reward: { nope: 1 } }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parse({}, { levels: [] }))).toBe("INVALID_CONTENT_PACK");
        const statless = { id: "x", trainSeconds: 1, trainedIn: "storehouse" };
        expect(
            code(() =>
                parseContentPack({
                    ...files,
                    units: [...files.units, statless],
                    map: undefined,
                    encounters: [{ id: "e", levels: [{ army: { x: 1 } }] }],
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
/** Marches to spawn-<level>, which holds encounter-a at that level in the fixture. */
const march = (
    c: Base,
    level: number,
    army: Record<string, number>,
    now: Date,
    spawnId = `spawn-${level}`
) => startMarch(pack, c, { id: `m${++nextId}`, spawnId }, army, now);
const marchWith = (p: typeof pack, c: Base, army: Record<string, number>) =>
    startMarch(p, c, { id: `m${++nextId}`, spawnId: "spawn-1" }, army, t0);

describe("marches", () => {
    it("fights with only the building level active when the march was sent", () => {
        const combatPack = parseContentPack({
            ...files,
            buildings: [
                ...files.buildings,
                {
                    id: "armory",
                    startingLevel: 1,
                    levels: [
                        {
                            buildSeconds: 0,
                            modifiers: [
                                { stat: "atk", percent: 200, class: "class-a", when: "attacking" },
                            ],
                        },
                        {
                            buildSeconds: 30,
                            modifiers: [{ stat: "atk", percent: 200, when: "defending" }],
                        },
                    ],
                },
            ],
        });
        const army = { "unit-a": 2 };
        const base = {
            ...foundBase(combatPack, { id: "c1", accountId: "a1", homeWorldId: "world" }, t0),
            position: home0,
            units: army,
        };
        const upgrading = startUpgrade(combatPack, base, { id: "job", buildingId: "armory" }, t0);

        const sentBefore = marchWith(combatPack, upgrading, army);
        const landed = settle(combatPack, sentBefore, at(60));
        expect(landed.buildings.armory).toEqual([2]);
        expect(foughtResult(landed.marches[0].result).winner).toBe("attacker");

        const sentAfter = startMarch(
            combatPack,
            upgrading,
            { id: "after-upgrade", spawnId: "spawn-1" },
            army,
            at(30)
        );
        const foughtAfter = settle(combatPack, sentAfter, at(90));
        expect(foughtResult(foughtAfter.marches[0].result).winner).toBe("draw");
    });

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
        expect(fought.marches[0].result).toEqual({ outcome: "fought", ...expected });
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
        expect(foughtResult(home.marches[0].result).winner).toBe("defender");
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

    it("limits marches out at once by grants and settles several in arrival order", () => {
        const c = withUnits({ "unit-a": 10 });
        expect(grantsFor(pack, c).marches).toBe(1);
        const one = march(c, 1, { "unit-a": 5 }, t0);
        expect(code(() => march(one, 1, { "unit-a": 1 }, t0))).toBe("MARCH_LIMIT_REACHED");

        // alpha-producer level 3 grants 2 more: 1 default + 2.
        const big = { ...c, buildings: { ...c.buildings, "alpha-producer": [3] } };
        expect(grantsFor(pack, big).marches).toBe(3);
        const a = march(big, 1, { "unit-a": 4 }, t0);
        const b = march(a, 1, { "unit-a": 3 }, at(30));
        const three = march(b, 1, { "unit-a": 3 }, at(40));
        expect(three.units["unit-a"]).toBe(0);
        expect(code(() => march(three, 1, { "unit-a": 1 }, at(40)))).toBe("MARCH_LIMIT_REACHED");

        // One read past every return settles all three. All went to spawn-1: the first wins and
        // depletes it, so the other two find nothing and bring everyone home.
        const home = settle(pack, three, at(200));
        expect(home.marches.map((m) => m.returned)).toEqual([true, true, true]);
        expect(home.marches.map((m) => m.result!.outcome)).toEqual([
            "fought",
            "no-target",
            "no-target",
        ]);
        const lost = foughtResult(home.marches[0].result).attackerLosses["unit-a"];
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
        expect(code(() => parseContentPack({ ...files, base: { grants: { nope: 1 } } }))).toBe(
            "INVALID_CONTENT_PACK"
        );
        expect(parseContentPack({ ...files, base: { grants: { marches: 4 } } }).base).toMatchObject(
            {
                grants: { marches: 4 },
            }
        );
    });

    it("rejects bad requests", () => {
        const c = withUnits({ "unit-a": 2 });
        const send = (spawnId: string, _: number, army: Record<string, number>) => () =>
            march(c, 1, army, t0, spawnId);
        expect(code(send("nope", 1, { "unit-a": 1 }))).toBe("UNKNOWN_SPAWN");
        expect(code(send("spawn-1", 1, {}))).toBe("INVALID_COUNT");
        expect(code(send("spawn-1", 1, { "unit-a": 0 }))).toBe("INVALID_COUNT");
        expect(code(send("spawn-1", 1, { "unit-a": 1.5 }))).toBe("INVALID_COUNT");
        expect(code(send("spawn-1", 1, { nope: 1 }))).toBe("UNKNOWN_UNIT");
        expect(code(send("spawn-1", 1, { "unit-a": 3 }))).toBe("INSUFFICIENT_UNITS");
        const withStatless = parseContentPack({
            ...files,
            units: [...files.units, { id: "x", trainSeconds: 1, trainedIn: "storehouse" }],
        });
        expect(
            code(() =>
                startMarch(
                    withStatless,
                    withUnits({ x: 1 }),
                    { id: "s", spawnId: "spawn-1" },
                    { x: 1 },
                    t0
                )
            )
        ).toBe("UNIT_CANNOT_FIGHT");
    });

    describe("march size", () => {
        it("has no cap when no source sets marchSize", () => {
            const c = withUnits({ "unit-a": 10 });
            expect(grantsFor(pack, c).marchSize).toBeNull();
            expect(marchWith(pack, c, { "unit-a": 10 }).units["unit-a"]).toBe(0);
        });

        it("uses the default cap: at the cap passes, one over is rejected", () => {
            const capped = parseContentPack({
                ...files,
                base: { grants: { marches: 1, marchSize: 4 } },
            });
            const c = withUnits({ "unit-a": 5, "unit-c": 1 });
            expect(grantsFor(capped, c)).toMatchObject({ marches: 1, marchSize: 4 });
            expect(marchWith(capped, c, { "unit-a": 3, "unit-c": 1 }).units["unit-a"]).toBe(2);
            expect(code(() => marchWith(capped, c, { "unit-a": 4, "unit-c": 1 }))).toBe(
                "MARCH_SIZE_EXCEEDED"
            );
        });

        it("adds building grants to the default cap", () => {
            // storehouse level 1 grants marchSize 3 in the fixture.
            const capped = parseContentPack({
                ...files,
                base: { grants: { marches: 1, marchSize: 2 } },
            });
            const withoutStorehouse = withUnits({ "unit-a": 6 });
            const c = {
                ...withoutStorehouse,
                buildings: { ...withoutStorehouse.buildings, storehouse: [1] },
            };
            expect(grantsFor(pack, c).marchSize).toBe(3);
            expect(grantsFor(capped, c).marchSize).toBe(5);
            expect(marchWith(capped, c, { "unit-a": 5 }).units["unit-a"]).toBe(1);
            expect(code(() => marchWith(capped, c, { "unit-a": 6 }))).toBe("MARCH_SIZE_EXCEEDED");
        });
    });
});

const parseMap = (map: object) => () =>
    parseContentPack({ ...files, map: { ...files.map, ...map } });
const spawn = { id: "s", encounterId: "encounter-a", level: 1, x: 0, y: 0, respawnSeconds: 1 };

const arrival = (c: Base) => ({ ...c.marches[0], marchId: c.marches[0].id });

describe("the map", () => {
    it("validates the grid and spawns", () => {
        expect(code(parseMap({}))).toBeUndefined();
        expect(parseContentPack({ ...files, map: undefined }).map.spawns).toEqual([]);
        expect(code(parseMap({ width: 0 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parseMap({ secondsPerTile: 0 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parseMap({ baseSize: 0 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parseMap({ baseSize: 21 }))).toBe("INVALID_CONTENT_PACK");
        expect(parseContentPack({ ...files, map: undefined }).map.baseSize).toBe(2);
        const bad = (s: object) => parseMap({ spawns: [{ ...spawn, ...s }] });
        expect(code(bad({}))).toBeUndefined();
        // A spawn must name an existing encounter, including when encounters.json is absent.
        expect(code(() => parseContentPack({ ...files, encounters: undefined }))).toBe(
            "INVALID_CONTENT_PACK"
        );
        expect(code(bad({ encounterId: "nope" }))).toBe("INVALID_CONTENT_PACK");
        expect(code(bad({ level: 4 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(bad({ x: 20 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(bad({ y: -1 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parseMap({ spawns: [spawn, { ...spawn, id: "t" }] }))).toBe(
            "INVALID_CONTENT_PACK"
        );
        expect(code(parseMap({ spawns: [spawn, { ...spawn, x: 1 }] }))).toBe(
            "INVALID_CONTENT_PACK"
        );
    });

    it("validates resource nodes", () => {
        const node = files.map.nodes[0];
        const bad = (n: object) => parseMap({ nodes: [{ ...node, ...n }] });
        expect(code(bad({}))).toBeUndefined();
        expect(parseContentPack({ ...files, map: undefined }).map.nodes).toEqual([]);
        expect(code(bad({ resource: "nope" }))).toBe("INVALID_CONTENT_PACK");
        expect(code(bad({ amount: 0 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(bad({ ratePerHour: 0 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(bad({ x: 20 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(bad({ respawnSeconds: -1 }))).toBe("INVALID_CONTENT_PACK");
        expect(code(parseMap({ nodes: [node, { ...node, x: 1 }] }))).toBe("INVALID_CONTENT_PACK");
        // A node can't share a tile with a spawn or another node.
        expect(code(parseMap({ spawns: [spawn], nodes: [{ ...node, x: 0, y: 0 }] }))).toBe(
            "INVALID_CONTENT_PACK"
        );
        expect(code(parseMap({ nodes: [node, { ...node, id: "n2" }] }))).toBe(
            "INVALID_CONTENT_PACK"
        );
    });

    it("sets travel time from straight-line distance", () => {
        expect(travelSeconds(pack, { x: 10, y: 4 }, { x: 10, y: 10 })).toBe(60);
        // 3-4-5 triangle: 5 tiles.
        expect(travelSeconds(pack, { x: 7, y: 6 }, { x: 10, y: 10 })).toBe(50);
        // sqrt(2) tiles rounds up to the next second.
        expect(travelSeconds(pack, { x: 9, y: 9 }, { x: 10, y: 10 })).toBe(15);

        const far = march(withUnits({ "unit-a": 5 }, { x: 0, y: 0 }), 1, { "unit-a": 5 }, t0);
        const leg = Math.ceil(Math.hypot(10, 10) * 10);
        expect(far.marches[0].arrivesAt).toEqual(at(leg));
        expect(far.marches[0].returnsAt).toEqual(at(2 * leg));
        expect(far.marches[0].target).toEqual({ x: 10, y: 10 });
    });

    it("depletes a spawn on a win and brings it back after respawnSeconds", () => {
        const sent = march(withUnits({ "unit-a": 5 }), 1, { "unit-a": 5 }, t0);
        const arrivals = sent.marches.map((m) => ({ ...m, spawnId: m.spawnId, marchId: m.id }));
        expect(
            replaySpawn(pack, { worldId: "world", spawnId: "spawn-1" }, arrivals, at(59)).up
        ).toBe(true);
        const gone = replaySpawn(pack, { worldId: "world", spawnId: "spawn-1" }, arrivals, at(60));
        expect(gone.up).toBe(false);
        expect(gone.respawnsAt).toEqual(at(360));
        expect(
            replaySpawn(pack, { worldId: "world", spawnId: "spawn-1" }, arrivals, at(359)).up
        ).toBe(false);
        expect(
            replaySpawn(pack, { worldId: "world", spawnId: "spawn-1" }, arrivals, at(360))
        ).toMatchObject({
            up: true,
            respawnsAt: null,
        });
    });

    it("does not deplete on a loss", () => {
        const sent = march(withUnits({ "unit-a": 1 }), 3, { "unit-a": 1 }, t0);
        const arrivals = sent.marches.map((m) => ({ ...m, marchId: m.id }));
        expect(
            replaySpawn(pack, { worldId: "world", spawnId: "spawn-3" }, arrivals, at(600)).up
        ).toBe(true);
    });

    it("sends a march that finds its spawn gone home without a fight", () => {
        // Another base's march, closer by, depletes spawn-1 at 50 s.
        const rival = {
            worldId: "world",
            spawnId: "spawn-1",
            marchId: "r",
            arrivesAt: at(50),
            army: { "unit-a": 5 },
        };
        const sent = march(withUnits({ "unit-a": 3 }), 1, { "unit-a": 3 }, t0);
        const home = settle(pack, sent, at(120), { spawnArrivals: [rival] });
        expect(home.marches[0].result).toEqual({ outcome: "no-target" });
        expect(home.units["unit-a"]).toBe(3);
        const alpha = settle(pack, withUnits({}), at(120)).resources.alpha;
        expect(home.resources.alpha).toBeCloseTo(alpha, 9);

        // Once it has respawned, the next march fights again.
        const later = march(home, 1, { "unit-a": 3 }, at(300));
        const back = settle(pack, later, at(420), { spawnArrivals: [rival] });
        expect(back.marches.at(-1)!.result!.outcome).toBe("fought");
    });

    it("resolves by arrival time, not by which base is read first", () => {
        // Base B is sent first but is further away; A arrives first and wins.
        const b = march(withUnits({ "unit-a": 5 }, { x: 10, y: 0 }), 1, { "unit-a": 5 }, t0);
        const a = march(withUnits({ "unit-a": 5 }), 1, { "unit-a": 5 }, at(10));
        const bHome = settle(pack, b, at(400), { spawnArrivals: [arrival(a)] });
        const aHome = settle(pack, a, at(400), { spawnArrivals: [arrival(b)] });
        expect(aHome.marches[0].result!.outcome).toBe("fought");
        expect(bHome.marches[0].result).toEqual({ outcome: "no-target" });
    });

    it("places 2 × 2 bases on aligned blocks clear of spawns and measures from their centre", () => {
        const big = parseContentPack({ ...files, map: { ...files.map, baseSize: 2 } });
        const placed: Array<{ x: number; y: number }> = [];
        // 10 × 10 blocks, minus the 3 holding spawns and the 1 holding a node.
        for (let i = 0; i < 96; i++) {
            placed.push(placeBase(big, "c", placed));
        }
        expect(code(() => placeBase(big, "c", placed))).toBe("MAP_FULL");
        expect(placed.every((t) => t.x % 2 === 0 && t.y % 2 === 0)).toBe(true);
        expect(new Set(placed.map((t) => `${t.x},${t.y}`)).size).toBe(96);
        // spawn-1 at (10, 10) and spawn-3 at (10, 16) sit in blocks anchored there.
        for (const t of [
            { x: 10, y: 10 },
            { x: 14, y: 10 },
            { x: 10, y: 16 },
            { x: 6, y: 10 },
        ]) {
            expect(placed).not.toContainEqual(t);
        }
        // A base anchored at (10, 4) covers (10-11, 4-5); its centre is (10.5, 4.5).
        const c = { ...withUnits({ "unit-a": 5 }), position: { x: 10, y: 4 } };
        const sent = startMarch(big, c, { id: "big", spawnId: "spawn-1" }, { "unit-a": 5 }, t0);
        expect(sent.marches[0].arrivesAt).toEqual(at(Math.ceil(Math.hypot(0.5, 5.5) * 10)));
        // An odd-sized map leaves its last column and row unused.
        const odd = parseContentPack({
            ...files,
            map: { width: 3, height: 3, secondsPerTile: 1, baseSize: 2, spawns: [] },
        });
        expect(placeBase(odd, "c", [])).toEqual({ x: 0, y: 0 });
        expect(code(() => placeBase(odd, "c", [{ x: 0, y: 0 }]))).toBe("MAP_FULL");
    });

    it("places bases deterministically on free tiles near the edge", () => {
        const first = placeBase(pack, "base-x", []);
        expect(placeBase(pack, "base-x", [])).toEqual(first);
        const { width, height } = pack.map;
        const edge = (t: { x: number; y: number }) =>
            Math.min(t.x, t.y, width - 1 - t.x, height - 1 - t.y) < EDGE_BAND;
        expect(edge(first)).toBe(true);
        const second = placeBase(pack, "base-x", [first]);
        expect(second).not.toEqual(first);
        expect(edge(second)).toBe(true);

        // A full band spills inward; a full map is refused.
        const tiny = parseContentPack({
            ...files,
            map: { width: 5, height: 5, secondsPerTile: 1, baseSize: 1, spawns: [] },
        });
        const band = [];
        for (let y = 0; y < 5; y++) {
            for (let x = 0; x < 5; x++) {
                if (!(x === 2 && y === 2)) {
                    band.push({ x, y });
                }
            }
        }
        expect(placeBase(tiny, "c", band)).toEqual({ x: 2, y: 2 });
        expect(code(() => placeBase(tiny, "c", [...band, { x: 2, y: 2 }]))).toBe("MAP_FULL");
        // Spawn tiles are never used.
        const spawnOnly = parseContentPack({
            ...files,
            map: { width: 1, height: 1, secondsPerTile: 1, baseSize: 1, spawns: [{ ...spawn }] },
        });
        expect(code(() => placeBase(spawnOnly, "c", []))).toBe("MAP_FULL");
    });
});

describe("recall", () => {
    it("walks an outbound march back in the time it has travelled, keeping every unit", () => {
        const sent = march(withUnits({ "unit-a": 5 }), 1, { "unit-a": 5 }, t0);
        const id = sent.marches[0].id;
        const back = recallMarch(pack, sent, id, at(20), "walk");
        expect(back.marches[0]).toMatchObject({
            result: { outcome: "recalled" },
            arrivesAt: at(20),
            returnsAt: at(40),
            returned: false,
        });
        expect(marchPhase(back.marches[0], at(30))).toBe("returning");
        // Past the original arrival nothing is fought.
        expect(settle(pack, back, at(39)).units["unit-a"]).toBe(0);
        const home = settle(pack, back, at(40));
        expect(home.units["unit-a"]).toBe(5);
        expect(home.marches[0].returned).toBe(true);
        const alpha = settle(pack, withUnits({}), at(40)).resources.alpha;
        expect(home.resources.alpha).toBeCloseTo(alpha, 9);
    });

    it("no longer depletes its spawn, so a later march by another base fights", () => {
        const a = march(withUnits({ "unit-a": 5 }), 1, { "unit-a": 5 }, t0);
        const recalled = recallMarch(pack, a, a.marches[0].id, at(10), "walk");
        // The application deletes the recalled arrival, so B replays without it. A's own march,
        // still on its base, never counts as an arrival either.
        const b = march(withUnits({ "unit-a": 5 }, { x: 10, y: 3 }), 1, { "unit-a": 5 }, t0);
        expect(b.marches[0].arrivesAt > at(60)).toBe(true);
        // Had A's arrival stayed, A would have depleted the spawn first.
        const raced = settle(pack, b, at(200), { spawnArrivals: [arrivalOf(a.marches[0])] });
        expect(raced.marches[0].result).toEqual({ outcome: "no-target" });
        const bHome = settle(pack, b, at(200), {});
        expect(bHome.marches[0].result!.outcome).toBe("fought");
        // A's next march (sent once home) also fights.
        const again = march(settle(pack, recalled, at(20)), 1, { "unit-a": 5 }, at(20));
        expect(settle(pack, again, at(200)).marches.at(-1)!.result!.outcome).toBe("fought");
    });

    it("brings an outbound or returning march home at once with instant", () => {
        const sent = march(withUnits({ "unit-a": 5 }), 1, { "unit-a": 5 }, t0);
        const id = sent.marches[0].id;
        const out = recallMarch(pack, sent, id, at(20), "instant");
        expect(out.marches[0]).toMatchObject({
            result: { outcome: "recalled" },
            returnsAt: at(20),
            returned: true,
        });
        expect(out.units["unit-a"]).toBe(5);

        const returning = recallMarch(pack, sent, id, at(80), "instant");
        const fought = foughtResult(returning.marches[0].result);
        expect(returning.marches[0]).toMatchObject({ returnsAt: at(80), returned: true });
        expect(returning.units["unit-a"]).toBe(5 - fought.attackerLosses["unit-a"]);
        const alpha = settle(pack, withUnits({}), at(80)).resources.alpha;
        expect(returning.resources.alpha).toBeCloseTo(alpha + 300, 9);
    });

    it("rejects marches that are unknown, home, or arrived for walk", () => {
        const sent = march(withUnits({ "unit-a": 5 }), 1, { "unit-a": 5 }, t0);
        const id = sent.marches[0].id;
        expect(code(() => recallMarch(pack, sent, "nope", at(10), "walk"))).toBe("NOT_FOUND");
        expect(code(() => recallMarch(pack, sent, id, at(60), "walk"))).toBe(
            "MARCH_NOT_RECALLABLE"
        );
        expect(code(() => recallMarch(pack, sent, id, at(120), "instant"))).toBe(
            "MARCH_NOT_RECALLABLE"
        );
        const walked = recallMarch(pack, sent, id, at(10), "walk");
        expect(code(() => recallMarch(pack, walked, id, at(15), "walk"))).toBe(
            "MARCH_NOT_RECALLABLE"
        );
        expect(code(() => recallMarch(pack, walked, id, at(15), "instant"))).toBeUndefined();
    });
});

describe("reports", () => {
    it("files a report when a march returns, dated returnsAt", () => {
        const sent = march(withUnits({ "unit-a": 5 }), 1, { "unit-a": 5 }, t0);
        expect(settle(pack, sent, at(119)).reports).toEqual([]);
        // Read long after the return: `at` is still returnsAt.
        const home = settle(pack, sent, at(500));
        const result = foughtResult(home.marches[0].result);
        expect(home.reports).toEqual([
            {
                id: sent.marches[0].id,
                type: "march.fought",
                at: at(120),
                payload: {
                    marchId: sent.marches[0].id,
                    spawnId: "spawn-1",
                    encounterId: "encounter-a",
                    level: 1,
                    targetBaseId: null,
                    nodeId: null,
                    result,
                    reward: { alpha: 300, beta: 100, items: { "crate-alpha": 1, "speedup-1m": 1 } },
                },
                read: false,
            },
        ]);
        // Settling again files nothing new.
        expect(settle(pack, home, at(900)).reports).toHaveLength(1);
    });

    it("records the reward actually added, and recalled and no-target returns", () => {
        const c = { ...withUnits({ "unit-a": 5 }), resources: { alpha: 900, beta: 0 } };
        const capped = settle(pack, march(c, 1, { "unit-a": 5 }, t0), at(120));
        // alpha fills up to its 1000 cap while the march is out, so less than 300 fits.
        const before = settle(pack, c, at(120)).resources.alpha;
        expect(capped.resources.alpha).toBe(1000);
        expect(capped.reports[0].payload.reward).toEqual({
            alpha: 1000 - before,
            beta: 100,
            items: { "crate-alpha": 1, "speedup-1m": 1 },
        });

        const sent = march(withUnits({ "unit-a": 5 }), 1, { "unit-a": 5 }, t0);
        const recalled = settle(
            pack,
            recallMarch(pack, sent, sent.marches[0].id, at(10), "walk"),
            at(20)
        );
        expect(recalled.reports[0]).toMatchObject({ type: "march.recalled", at: at(20) });

        const rival = {
            worldId: "world",
            spawnId: "spawn-1",
            marchId: "r",
            arrivesAt: at(50),
            army: { "unit-a": 5 },
        };
        const empty = settle(pack, sent, at(120), { spawnArrivals: [rival] });
        expect(empty.reports[0]).toMatchObject({
            type: "march.no-target",
            payload: { reward: {} },
        });
    });

    it("keeps the first report of an id, as it was", () => {
        const first = { id: "r", type: "first", at: t0, payload: {} };
        const filed = fileReport([], first).map((report) => ({ ...report, read: true }));
        const again = fileReport(filed, { ...first, type: "again", at: at(1) });
        expect(again).toEqual([{ ...first, read: true }]);
        expect(fileReport(again, { ...first, id: "s" }).map((report) => report.id)).toEqual([
            "r",
            "s",
        ]);
    });
});
