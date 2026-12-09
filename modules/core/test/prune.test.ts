import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    foundColony,
    parseContentPack,
    replaySpawn,
    settle,
    spawnPruneBefore,
    startMarch,
    type Colony,
    type SpawnArrival,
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
    map: { ...load("map.json"), colonySize: 1 },
};
// spawn-1: 2 × unit-a, back 300 s after a win.
const pack = parseContentPack(files);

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
const spawnRows = (seed: number): SpawnArrival[] => {
    const r = rng(seed);
    return Array.from({ length: 40 }, (_, i) => ({
        spawnId: "spawn-1",
        marchId: `m${String(i).padStart(2, "0")}`,
        // Some share a moment, so ties by march id are covered.
        arrivesAt: at(r(4000)),
        army: { "unit-a": 1 + r(4) },
        modifiers: [],
    }));
};

const rowsOf = (...cs: Colony[]): SpawnArrival[] =>
    cs.flatMap((x) =>
        x.marches.map((m) => ({
            spawnId: "spawn-1",
            marchId: m.id,
            arrivesAt: m.arrivesAt,
            army: m.army,
            modifiers: m.modifiers,
        }))
    );

describe("pruning spawn arrivals", () => {
    it("gives every row it keeps the same result, at any limit", () => {
        for (let seed = 1; seed <= 20; seed++) {
            const all = spawnRows(seed);
            const full = replaySpawn(pack, "spawn-1", all, at(5000));
            for (let limit = 0; limit <= 4000; limit += 50) {
                const cut = spawnPruneBefore(pack, "spawn-1", all, at(limit));
                if (!cut) {
                    continue;
                }
                const kept = all.filter((a) => a.arrivesAt >= cut);
                for (const now of [cut, at(limit), at(4100), at(5000)]) {
                    const before = replaySpawn(pack, "spawn-1", all, now);
                    const after = replaySpawn(pack, "spawn-1", kept, now);
                    expect(after.up).toBe(before.up);
                    expect(after.respawnsAt).toEqual(before.respawnsAt);
                    for (const a of kept.filter((x) => x.arrivesAt <= now)) {
                        expect(after.results.get(a.marchId)).toEqual(before.results.get(a.marchId));
                    }
                }
                expect(cut <= at(limit)).toBe(true);
                expect(full.results.size).toBe(all.length);
            }
        }
    });

    it("never cuts inside a respawn wait", () => {
        const rows: SpawnArrival[] = [
            {
                spawnId: "spawn-1",
                marchId: "a",
                arrivesAt: at(0),
                army: { "unit-a": 5 },
                modifiers: [],
            },
            {
                spawnId: "spawn-1",
                marchId: "b",
                arrivesAt: at(100),
                army: { "unit-a": 5 },
                modifiers: [],
            },
            {
                spawnId: "spawn-1",
                marchId: "c",
                arrivesAt: at(400),
                army: { "unit-a": 5 },
                modifiers: [],
            },
        ];
        // b finds no-target: cutting at b would let it fight.
        expect(spawnPruneBefore(pack, "spawn-1", rows, at(399))).toEqual(at(0));
        expect(spawnPruneBefore(pack, "spawn-1", rows, at(400))).toEqual(at(400));
    });

    it("settles every colony the same with or without the pruned rows, whichever is read first", () => {
        // 6 tiles from spawn-1: 60 s each way. a1 wins at 60 and depletes the spawn until 360; b1
        // arrives at 120 and finds nothing; c1 arrives at 420 and a2 at 520, after the respawn.
        const colony = (id: string): Colony => ({
            ...foundColony(pack, { id, accountId: id }, t0),
            position: { x: 10, y: 4 },
            units: { "unit-a": 20 },
        });
        const send = (c: Colony, id: string, now: Date) =>
            startMarch(pack, c, { id, spawnId: "spawn-1" }, { "unit-a": 5 }, now);
        let a = send(colony("a"), "a1", at(0));
        let b = send(colony("b"), "b1", at(60));
        let c = colony("c");
        const rows = () => rowsOf(a, b, c);

        // a and b save results for a1 and b1; c sends c1, then a sends a2.
        a = settle(pack, a, at(200), rows());
        b = settle(pack, b, at(200), rows());
        c = send(c, "c1", at(360));
        a = send(a, "a2", at(460));
        expect(a.marches.map((m) => m.result?.outcome ?? null)).toEqual(["fought", null]);
        expect(b.marches[0].result).toEqual({ outcome: "no-target" });

        const all = rows();
        // The earliest arrival of a march without a result is c1's, at 420.
        expect(spawnPruneBefore(pack, "spawn-1", all, at(120))).toEqual(at(60));
        const cut = spawnPruneBefore(pack, "spawn-1", all, at(420))!;
        expect(cut).toEqual(at(420));
        const kept = all.filter((r) => r.arrivesAt >= cut);
        expect(kept.map((r) => r.marchId).toSorted()).toEqual(["a2", "c1"]);

        for (const order of [
            [a, b, c],
            [c, b, a],
        ]) {
            const full = order.map((x) => settle(pack, x, at(1000), all));
            const pruned = order.map((x) => settle(pack, x, at(1000), kept));
            expect(pruned).toEqual(full);
        }
        expect(settle(pack, c, at(1000), kept).marches[0].result?.outcome).toBe("fought");
    });
});
