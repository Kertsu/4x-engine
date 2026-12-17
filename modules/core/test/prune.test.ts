import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import {
    alliedBy,
    foundBase,
    isAtNode,
    isAtSpawn,
    nodeArrivalOf,
    nodePruneBefore,
    parseContentPack,
    replayNode,
    replaySpawn,
    settle,
    spawnPruneBefore,
    startGather,
    startMarch,
    type Base,
    type Membership,
    type NodeArrival,
    type NodePoint,
    type SpawnArrival,
    type SpawnPoint,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
    roles: load("roles.json"),
    map: { ...load("map.json"), baseSize: 1 },
};
// spawn-1: 2 × unit-a, back 300 s after a win.
const pack = parseContentPack(files);

// The property tests replay thousands of cuts and take seconds each on a quiet machine, far more
// than Vitest's default five on a busy one.
vi.setConfig({ testTimeout: 120_000 });

/**
 * spawn-1 and node-1 on the map of the world the bases below are founded in, and the same ones on
 * another world's map, which share the tables with them.
 */
const SPAWN: SpawnPoint = { worldId: "world", spawnId: "spawn-1" };
const OTHER_SPAWN: SpawnPoint = { worldId: "other", spawnId: "spawn-1" };
const NODE: NodePoint = { worldId: "world", nodeId: "node-1" };
const OTHER_NODE: NodePoint = { worldId: "other", nodeId: "node-1" };

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);

/** A small deterministic generator, so the cases are random-looking but repeatable. */
function rng(seed: number) {
    let s = seed;
    return (n: number) => {
        s = (s * 1103515245 + 12345) % 2 ** 31;
        return s % n;
    };
}

// Armies of 1 lose to the spawn, 3 or more win, 2 draw: a mix of wins, losses and no-targets.
const spawnRows = (seed: number, point = SPAWN): Array<SpawnArrival> => {
    const r = rng(seed);
    return Array.from({ length: 40 }, (_, i) => ({
        ...point,
        marchId: `${point.worldId}-m${String(i).padStart(2, "0")}`,
        // Some share a moment, so ties by march id are covered.
        arrivesAt: at(r(4000)),
        army: { "unit-a": 1 + r(4) },
        modifiers: [],
    }));
};

const rowsOf = (...cs: Array<Base>): Array<SpawnArrival> =>
    cs.flatMap((x) =>
        x.marches.map((m) => ({
            worldId: m.worldId,
            spawnId: "spawn-1",
            marchId: m.id,
            arrivesAt: m.arrivesAt,
            army: m.army,
            modifiers: m.modifiers,
        }))
    );

describe("pruning spawn arrivals", () => {
    it("gives every row it keeps the same result, at any limit, in each world alone", () => {
        let cuts = 0;
        let blindCuts = 0;
        for (let seed = 1; seed <= 20; seed++) {
            // spawn-1 on two worlds' maps, its rows mixed as the table holds them.
            const own = spawnRows(seed);
            const other = spawnRows(seed + 1000, OTHER_SPAWN);
            const all = [...own, ...other].toSorted((left, right) =>
                left.marchId.slice(-2).localeCompare(right.marchId.slice(-2))
            );
            // Every replay of the uncut rows, once: many cuts compare with the same moment.
            const uncut = new Map<string, ReturnType<typeof replaySpawn>>();
            const replayAll = (each: SpawnPoint, now: Date) => {
                const key = `${each.worldId} ${now.getTime()}`;
                if (!uncut.has(key)) {
                    uncut.set(key, replaySpawn(pack, each, all, now));
                }
                return uncut.get(key)!;
            };
            for (const [point, alone] of [
                [SPAWN, own],
                [OTHER_SPAWN, other],
            ] as const) {
                const full = replaySpawn(pack, point, all, at(5000));
                expect(full).toEqual(replaySpawn(pack, point, alone, at(5000)));
                expect(full.results.size).toBe(alone.length);
                for (let limit = 0; limit <= 4000; limit += 50) {
                    const cut = spawnPruneBefore(pack, point, all, at(limit));
                    // Each world is cut where it would be if it stood alone.
                    expect(cut).toEqual(spawnPruneBefore(pack, point, alone, at(limit)));
                    // As one timeline, the two worlds' rows would often be cut elsewhere.
                    const blind = all.map((row) => ({ ...row, ...point }));
                    if (
                        spawnPruneBefore(pack, point, blind, at(limit))?.getTime() !==
                        cut?.getTime()
                    ) {
                        blindCuts += 1;
                    }
                    if (!cut) {
                        continue;
                    }
                    // Pruning deletes only that world's rows before the cut.
                    const kept = all.filter((a) => !isAtSpawn(a, point) || a.arrivesAt >= cut);
                    cuts += all.length - kept.length;
                    for (const now of [cut, at(limit), at(4100), at(5000)]) {
                        for (const each of [SPAWN, OTHER_SPAWN]) {
                            const before = replayAll(each, now);
                            const after = replaySpawn(pack, each, kept, now);
                            expect(after.up).toBe(before.up);
                            expect(after.respawnsAt).toEqual(before.respawnsAt);
                            for (const a of kept.filter((x) => x.arrivesAt <= now)) {
                                if (isAtSpawn(a, each)) {
                                    expect(after.results.get(a.marchId)).toEqual(
                                        before.results.get(a.marchId)
                                    );
                                }
                            }
                        }
                    }
                    expect(cut <= at(limit)).toBe(true);
                }
            }
        }
        // The cases do cut rows, and a cut blind to worlds would differ, so the comparison means
        // something.
        expect(cuts).toBeGreaterThan(100);
        expect(blindCuts).toBeGreaterThan(10);
    });

    it("never cuts inside a respawn wait", () => {
        const rows: Array<SpawnArrival> = [
            {
                ...SPAWN,
                marchId: "a",
                arrivesAt: at(0),
                army: { "unit-a": 5 },
                modifiers: [],
            },
            {
                ...SPAWN,
                marchId: "b",
                arrivesAt: at(100),
                army: { "unit-a": 5 },
                modifiers: [],
            },
            {
                ...SPAWN,
                marchId: "c",
                arrivesAt: at(400),
                army: { "unit-a": 5 },
                modifiers: [],
            },
        ];
        // b finds no-target: cutting at b would let it fight.
        expect(spawnPruneBefore(pack, SPAWN, rows, at(399))).toEqual(at(0));
        expect(spawnPruneBefore(pack, SPAWN, rows, at(400))).toEqual(at(400));
    });

    it("settles every base the same with or without the pruned rows, whichever is read first", () => {
        // 6 tiles from spawn-1: 60 s each way. a1 wins at 60 and depletes the spawn until 360; b1
        // arrives at 120 and finds nothing; c1 arrives at 420 and a2 at 520, after the respawn.
        const base = (id: string): Base => ({
            ...foundBase(pack, { id, accountId: id, homeWorldId: "world" }, t0),
            position: { x: 10, y: 4 },
            units: { "unit-a": 20 },
        });
        const send = (c: Base, id: string, now: Date) =>
            startMarch(pack, c, { id, spawnId: "spawn-1" }, { "unit-a": 5 }, now);
        let a = send(base("a"), "a1", at(0));
        let b = send(base("b"), "b1", at(60));
        let c = base("c");
        const rows = () => rowsOf(a, b, c);

        // a and b save results for a1 and b1; c sends c1, then a sends a2.
        a = settle(pack, a, at(200), { spawnArrivals: rows() });
        b = settle(pack, b, at(200), { spawnArrivals: rows() });
        c = send(c, "c1", at(360));
        a = send(a, "a2", at(460));
        expect(a.marches.map((m) => m.result?.outcome ?? null)).toEqual(["fought", null]);
        expect(b.marches[0].result).toEqual({ outcome: "no-target" });

        const all = rows();
        // The earliest arrival of a march without a result is c1's, at 420.
        expect(spawnPruneBefore(pack, SPAWN, all, at(120))).toEqual(at(60));
        const cut = spawnPruneBefore(pack, SPAWN, all, at(420))!;
        expect(cut).toEqual(at(420));
        const kept = all.filter((r) => r.arrivesAt >= cut);
        expect(kept.map((r) => r.marchId).toSorted()).toEqual(["a2", "c1"]);

        for (const order of [
            [a, b, c],
            [c, b, a],
        ]) {
            const full = order.map((x) => settle(pack, x, at(1000), { spawnArrivals: all }));
            const pruned = order.map((x) => settle(pack, x, at(1000), { spawnArrivals: kept }));
            expect(pruned).toEqual(full);
        }
        expect(settle(pack, c, at(1000), { spawnArrivals: kept }).marches[0].result?.outcome).toBe(
            "fought"
        );
    });
});

// node-1: 300 beta at 1 per second, back 600 s after it empties. unit-a carries 100.
const nodeRows = (seed: number, point = NODE): Array<NodeArrival> => {
    const r = rng(seed);
    return Array.from({ length: 30 }, (_, i) => {
        const arrivesAt = at(r(8000));
        return {
            ...point,
            marchId: `${point.worldId}-m${String(i).padStart(2, "0")}`,
            // Three bases on that map, so some arrivals fight and some find the node occupied.
            baseId: baseOf(point, r(3)),
            arrivesAt,
            army: { "unit-a": 1 + r(3) },
            modifiers: [],
            loadPercent: 0,
            speedPercent: r(2) * 50,
            recalledAt: r(5) === 0 ? new Date(arrivesAt.getTime() + (1 + r(200)) * 1000) : null,
        };
    });
};
/** Base c0, c1 or c2 of the world `point` is in: c0–c2 in "world", o-c0–o-c2 in "other". */
const baseOf = (point: NodePoint, index: number) =>
    `${point.worldId === NODE.worldId ? "" : "o-"}c${index}`;
const nodeRow = (marchId: string, s: number, baseId = "c1"): NodeArrival => ({
    ...NODE,
    marchId,
    baseId,
    arrivesAt: at(s),
    army: { "unit-a": 1 },
    modifiers: [],
    loadPercent: 0,
    speedPercent: 0,
    recalledAt: null,
});
const nodeRowsOf = (...cs: Array<Base>) =>
    cs.flatMap((x) => x.marches.filter((m) => m.nodeId).map((m) => nodeArrivalOf(x.id, m)));

/** The world's bases c0–c2 joining and leaving its alliances x and y at random moments. */
const histories = (seed: number, point = NODE): Array<Membership> => {
    const r = rng(seed * 7919);
    return [0, 1, 2].flatMap((index) => {
        const baseId = baseOf(point, index);
        const out: Array<Membership> = [];
        for (let t = r(1000); t < 8000; t += 1 + r(3000)) {
            const end = t + 1 + r(3000);
            out.push({
                baseId,
                allianceId: `${point.worldId}-${r(2) === 0 ? "x" : "y"}`,
                joinedAt: at(t),
                leftAt: end < 8000 ? at(end) : null,
            });
            t = end;
        }
        return out;
    });
};

describe("pruning node arrivals", () => {
    it("gives every row it keeps the same result, at any limit, in each world alone", () => {
        let cuts = 0;
        let blindCuts = 0;
        let occupiedByAllies = 0;
        for (let seed = 1; seed <= 20; seed++) {
            // node-1 on two worlds' maps, its rows mixed as the table holds them.
            const own = nodeRows(seed);
            const other = nodeRows(seed + 1000, OTHER_NODE);
            const all = [...own, ...other].toSorted((left, right) =>
                left.marchId.slice(-2).localeCompare(right.marchId.slice(-2))
            );
            // Odd seeds replay with alliances changing over time; even ones without.
            const history =
                seed % 2 ? [...histories(seed), ...histories(seed + 1000, OTHER_NODE)] : [];
            const allied = alliedBy(history);
            // Every replay of the uncut rows, once: many cuts compare with the same moment.
            const uncut = new Map<string, ReturnType<typeof replayNode>>();
            const replayAll = (each: NodePoint, now: Date) => {
                const key = `${each.worldId} ${now.getTime()}`;
                if (!uncut.has(key)) {
                    uncut.set(key, replayNode(pack, each, all, now, allied));
                }
                return uncut.get(key)!;
            };
            for (const [point, alone] of [
                [NODE, own],
                [OTHER_NODE, other],
            ] as const) {
                const full = replayNode(pack, point, all, at(10_000), allied);
                expect(full).toEqual(replayNode(pack, point, alone, at(10_000), allied));
                // Arrivals that find the node occupied only because of an alliance.
                const apart = replayNode(pack, point, all, at(10_000)).visits;
                const occupied = (visits: typeof apart, id: string) =>
                    visits.get(id)?.result.outcome === "occupied";
                occupiedByAllies += alone.filter(
                    (r) => occupied(full.visits, r.marchId) && !occupied(apart, r.marchId)
                ).length;
                for (let limit = 0; limit <= 8000; limit += 100) {
                    const cut = nodePruneBefore(pack, point, all, at(limit), allied);
                    // Each world is cut where it would be if it stood alone.
                    expect(cut).toEqual(nodePruneBefore(pack, point, alone, at(limit), allied));
                    // As one timeline, the two worlds' rows would often be cut elsewhere.
                    const blind = all.map((row) => ({ ...row, ...point }));
                    const blindCut = nodePruneBefore(pack, point, blind, at(limit), allied);
                    if (blindCut?.getTime() !== cut?.getTime()) {
                        blindCuts += 1;
                    }
                    if (!cut) {
                        continue;
                    }
                    // Pruning deletes only that world's rows before the cut, and the stints that
                    // ended before the earliest arrival left on any map, as PruneService does.
                    const kept = all.filter((a) => !isAtNode(a, point) || a.arrivesAt >= cut);
                    const earliest = Math.min(...kept.map((a) => a.arrivesAt.getTime()));
                    const keptHistory = history.filter(
                        (m) => !m.leftAt || m.leftAt.getTime() >= earliest
                    );
                    cuts += all.length - kept.length;
                    for (const now of [cut, at(limit), at(8100), at(10_000)]) {
                        for (const each of [NODE, OTHER_NODE]) {
                            const before = replayAll(each, now);
                            const after = replayNode(pack, each, kept, now, alliedBy(keptHistory));
                            expect(after.occupant).toEqual(before.occupant);
                            expect(after.left).toBe(before.left);
                            expect(after.respawnsAt).toEqual(before.respawnsAt);
                            const prunedHere = each === point ? cut : null;
                            expect(after.defences).toEqual(
                                before.defences.filter((d) => !prunedHere || d.at >= prunedHere)
                            );
                            for (const a of kept.filter((x) => isAtNode(x, each))) {
                                expect(after.visits.get(a.marchId)).toEqual(
                                    before.visits.get(a.marchId)
                                );
                            }
                        }
                    }
                }
            }
        }
        // The cases do cut rows, a cut blind to worlds would differ, and alliances do spare some
        // fights, so the comparison means something.
        expect(cuts).toBeGreaterThan(100);
        expect(blindCuts).toBeGreaterThan(10);
        expect(occupiedByAllies).toBeGreaterThan(5);
    });

    it("never cuts while the node is held or not yet full again", () => {
        // a holds the node from 0 until it carries 100, at 100 (b, of the same base, finds it
        // occupied); the pool then holds 200, and c takes 100 more, so it is never full again.
        const rows = [nodeRow("a", 0), nodeRow("b", 50), nodeRow("c", 150), nodeRow("d", 2000)];
        expect(nodePruneBefore(pack, NODE, rows, at(150))).toEqual(at(0));
        expect(nodePruneBefore(pack, NODE, rows, at(2000))).toEqual(at(0));
    });

    it("settles every base the same with or without the pruned rows, whichever is read first", () => {
        const base = (id: string): Base => ({
            ...foundBase(pack, { id, accountId: id, homeWorldId: "world" }, t0),
            position: { x: 6, y: 4 },
            units: { "unit-a": 5 },
        });
        const gather = (c: Base, id: string, units: number, now: Date) =>
            startGather(pack, c, { id, nodeId: "node-1" }, { "unit-a": units }, now);
        // 6 tiles away: 60 s each way. a's 3 units empty the node (300) at 360, home at 420; it
        // refills at 960. b arrives at 1060 and c at 1100, after the refill.
        let a = gather(base("a"), "a1", 3, at(0));
        let b = base("b");
        let c = base("c");
        a = settle(pack, a, at(500), { nodeArrivals: nodeRowsOf(a, b, c) });
        expect(a.marches[0].result).toMatchObject({ outcome: "gathered", gathered: { beta: 300 } });
        b = gather(b, "b1", 1, at(1000));
        c = gather(c, "c1", 2, at(1040));
        const all = nodeRowsOf(a, b, c);
        const cut = nodePruneBefore(pack, NODE, all, at(1060))!;
        expect(cut).toEqual(at(1060));
        const kept = all.filter((r) => r.arrivesAt >= cut);
        expect(kept.map((r) => r.marchId)).toEqual(["b1", "c1"]);
        for (const order of [
            [a, b, c],
            [c, b, a],
        ]) {
            const full = order.map((x) => settle(pack, x, at(2000), { nodeArrivals: all }));
            const pruned = order.map((x) => settle(pack, x, at(2000), { nodeArrivals: kept }));
            expect(pruned).toEqual(full);
        }
    });
});
