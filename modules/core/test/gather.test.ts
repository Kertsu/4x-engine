import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    alliedBy,
    foundBase,
    marchPhase,
    nodeArrivalOf,
    parseContentPack,
    recallMarch,
    replayNode,
    settle,
    startGather,
    type Base,
    type Membership,
    type NodeArrival,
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
    // 1 × 1 bases keep travel exact: (6, 4) is 6 tiles, 60 s, from node-1 at (6, 10).
    map: { ...load("map.json"), baseSize: 1 },
};
// node-1: 300 beta at 1 per second, back 600 s after it empties. unit-a carries 100.
const pack = parseContentPack(files);

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const base = (id: string, units: Record<string, number>, role: string | null = null): Base => ({
    ...foundBase(pack, { id, accountId: id, homeWorldId: "world" }, t0),
    position: { x: 6, y: 4 },
    units,
    role,
});
let ids = 0;
const gather = (c: Base, army: Record<string, number>, now = t0, id = `m${++ids}`) =>
    startGather(pack, c, { id, nodeId: "node-1" }, army, now);
const rows = (...cs: Array<Base>): Array<NodeArrival> =>
    cs.flatMap((c) => c.marches.filter((m) => m.nodeId).map((m) => nodeArrivalOf(c.id, m)));
const beta = (c: Base) => c.resources.beta;
/** A settled base as it is after saving and loading it: loading leaves out its reports. */
const reload = (c: Base): Base => ({ ...c, reports: [] });

describe("gathering", () => {
    it("rejects an unknown node", () => {
        expect(() =>
            startGather(pack, base("a", { "unit-a": 1 }), { id: "x", nodeId: "no" }, {}, t0)
        ).toThrow("unknown node");
    });

    it("gathers until full, then carries it home and files a report", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        const m = a.marches[0];
        expect(m.arrivesAt).toEqual(at(60));
        // Capacity 200 at 1 per second: leaves at 260, home at 320.
        const mid = settle(pack, a, at(100), { nodeArrivals: rows(a) });
        expect(marchPhase(mid.marches[0], at(100))).toBe("gathering");
        expect(mid.marches[0].result).toBeNull();
        expect(mid.marches[0].returnsAt).toEqual(at(320));
        // Without node arrivals, a settle leaves a gathering march as it is.
        expect(settle(pack, mid, at(100)).marches[0]).toEqual(mid.marches[0]);

        const home = settle(pack, a, at(320), { nodeArrivals: rows(a) });
        expect(home.marches[0]).toMatchObject({
            result: { outcome: "gathered", gathered: { beta: 200 }, losses: {} },
            returnsAt: at(320),
            returned: true,
        });
        expect(home.units).toEqual({ "unit-a": 2 });
        expect(beta(home)).toBe(beta(a) + 200);
        expect(home.reports[0]).toMatchObject({
            type: "march.gathered",
            at: at(320),
            payload: { nodeId: "node-1", reward: { beta: 200 } },
        });
    });

    it("shares one pool: it runs dry, refills after respawnSeconds, and is empty until then", () => {
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 });
        // b leaves after a, and takes the 200 a left.
        const b = gather(base("b", { "unit-a": 5 }), { "unit-a": 5 }, at(200));
        const c = gather(base("c", { "unit-a": 1 }), { "unit-a": 1 }, at(500));
        const d = gather(base("d", { "unit-a": 1 }), { "unit-a": 1 }, at(900));
        const all = rows(a, b, c, d);
        const state = replayNode(pack, { worldId: "world", nodeId: "node-1" }, all, at(1000));
        expect(state.visits.get(a.marches[0].id)).toMatchObject({
            result: { gathered: { beta: 100 } },
            departsAt: at(160),
        });
        // b arrives at 260 and empties the node at 460; it refills at 1060.
        expect(state.visits.get(b.marches[0].id)).toMatchObject({
            result: { gathered: { beta: 200 } },
            departsAt: at(460),
        });
        expect(state.visits.get(c.marches[0].id)?.result).toEqual({ outcome: "no-target" });
        expect(state.respawnsAt).toEqual(at(1060));
        expect(state.occupant).toBeNull();
        // d arrives at 960, still too early.
        expect(state.visits.get(d.marches[0].id)?.result).toEqual({ outcome: "no-target" });
        const e = gather(base("e", { "unit-a": 1 }), { "unit-a": 1 }, at(1000));
        const later = replayNode(
            pack,
            { worldId: "world", nodeId: "node-1" },
            rows(a, b, c, d, e),
            at(1100)
        );
        expect(later.occupant?.marchId).toBe(e.marches[0].id);
        expect(later.left).toBe(300);
    });

    it("raises capacity and speed with the role's load and gatherSpeed effects", () => {
        // role-a: +150 % load, so one unit-a carries 250, and +100 % speed, 2 per second.
        const a = gather(base("a", { "unit-a": 1 }, "role-a"), { "unit-a": 1 });
        expect(a.marches[0].gather).toMatchObject({ loadPercent: 150, speedPercent: 100 });
        const s = replayNode(pack, { worldId: "world", nodeId: "node-1" }, rows(a), at(400));
        expect(s.visits.get(a.marches[0].id)).toEqual({
            result: { outcome: "gathered", gathered: { beta: 250 }, losses: {} },
            departsAt: at(60 + 125),
        });
    });

    it("makes a later march fight the occupant: the winner keeps gathering", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        // b arrives at 100, when a carries 40.
        const strong = gather(base("b", { "unit-a": 10 }), { "unit-a": 10 }, at(40));
        const s = replayNode(
            pack,
            { worldId: "world", nodeId: "node-1" },
            rows(a, strong),
            at(100)
        );
        expect(s.visits.get(a.marches[0].id)).toMatchObject({
            result: { outcome: "gathered", gathered: {}, losses: { "unit-a": 2 } },
            departsAt: at(100),
        });
        expect(s.occupant?.marchId).toBe(strong.marches[0].id);
        // A win leaves no defender standing, so a has no survivors to carry its 40 home.
        const aHome = settle(pack, a, at(160), { nodeArrivals: rows(a, strong) });
        expect(aHome.marches[0].returned).toBe(true);
        expect(beta(aHome)).toBe(beta(a));

        const weak = gather(base("b", { "unit-a": 1 }), { "unit-a": 1 }, at(40));
        const s2 = replayNode(pack, { worldId: "world", nodeId: "node-1" }, rows(a, weak), at(400));
        expect(s2.visits.get(weak.marches[0].id)?.result).toMatchObject({
            outcome: "fought",
            winner: "defender",
        });
        // a keeps the 40 it had and fills up with its survivors.
        const kept = s2.visits.get(a.marches[0].id)!.result;
        expect(kept).toMatchObject({ outcome: "gathered" });
        const bHome = settle(pack, weak, at(160), { nodeArrivals: rows(a, weak) });
        expect(bHome.units).toEqual({ "unit-a": 0 });
        expect(bHome.reports[0].type).toBe("march.fought");
    });

    it("files the holder a march.attacked report for each fight, once", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        const weak = gather(base("b", { "unit-a": 1 }), { "unit-a": 1 }, at(40), "w1");
        const strong = gather(base("c", { "unit-a": 10 }), { "unit-a": 10 }, at(100), "s1");
        // weak loses at 100; strong wins at 160, when a carries 100 it can no longer carry.
        const all = rows(a, weak, strong);
        const mid = settle(pack, a, at(120), { nodeArrivals: all });
        expect(mid.reports).toEqual([
            expect.objectContaining({
                id: "w1",
                type: "march.attacked",
                at: at(100),
                payload: expect.objectContaining({
                    marchId: a.marches[0].id,
                    attackerBaseId: "b",
                    nodeId: "node-1",
                    result: expect.objectContaining({ outcome: "fought", winner: "defender" }),
                    lost: {},
                }),
            }),
        ]);
        // Read and settled again while still gathering: the report isn't filed twice or reset.
        const read = { ...mid, reports: mid.reports.map((r) => ({ ...r, read: true })) };
        expect(settle(pack, read, at(130), { nodeArrivals: all }).reports).toEqual(read.reports);

        const end = settle(pack, read, at(400), { nodeArrivals: all });
        expect(end.reports.map((r) => [r.id, r.type])).toEqual([
            ["w1", "march.attacked"],
            ["s1", "march.attacked"],
            [a.marches[0].id, "march.gathered"],
        ]);
        expect(end.reports[1]).toMatchObject({
            at: at(160),
            payload: { attackerBaseId: "c", result: { winner: "attacker" }, lost: { beta: 100 } },
        });
        // Whichever base is read first, and in whichever row order, a ends the same.
        const fresh = settle(pack, a, at(400), { nodeArrivals: all.toReversed() });
        expect(fresh.reports.map((r) => r.payload)).toEqual(end.reports.map((r) => r.payload));
        expect(settle(pack, strong, at(400), { nodeArrivals: all }).marches).toEqual(
            settle(pack, strong, at(400), { nodeArrivals: all.toReversed() }).marches
        );
    });

    it("reports a fight once, whenever its arrival becomes visible", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        const weak = gather(base("b", { "unit-a": 1 }), { "unit-a": 1 }, at(40), "w1");
        const all = { nodeArrivals: rows(a, weak) };
        // a settles past the fight at 100 before b's arrival row is committed.
        const unaware = reload(settle(pack, a, at(110), { nodeArrivals: rows(a) }));
        // Without a fight there is nothing to note, so it isn't a change to save.
        expect(unaware.marches[0].gather).toEqual(a.marches[0].gather);

        const aware = settle(pack, unaware, at(120), all);
        expect(aware.reports.map((r) => [r.id, r.at])).toEqual([["w1", at(100)]]);

        const later = settle(pack, reload(aware), at(120), all);
        expect(later).toEqual(reload(aware));
        const recalled = recallMarch(
            pack,
            later,
            a.marches[0].id,
            at(130),
            "walk",
            all.nodeArrivals
        );
        expect(recalled.marches[0].result).toMatchObject({ outcome: "gathered" });
        expect(recalled.reports).toEqual([]);
        // What a march has reported stays off its arrival row.
        expect(nodeArrivalOf("a", aware.marches[0])).toEqual(nodeArrivalOf("a", a.marches[0]));
        const end = settle(pack, reload(aware), at(400), all);
        expect(end.reports.map((r) => r.id)).toEqual([a.marches[0].id]);
    });

    it("lets an allied march find the node occupied instead of fighting", () => {
        // role-a grants a second march.
        const a = gather(base("a", { "unit-a": 3 }, "role-a"), { "unit-a": 1 });
        const a2 = gather(a, { "unit-a": 2 }, at(10));
        const s = replayNode(pack, { worldId: "world", nodeId: "node-1" }, rows(a2), at(100));
        expect(s.visits.get(a2.marches[1].id)?.result).toEqual({ outcome: "occupied" });
        expect(s.occupant?.marchId).toBe(a2.marches[0].id);
    });

    it("gives the same results whichever base is read first", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        const b = gather(base("b", { "unit-a": 10 }), { "unit-a": 10 }, at(40));
        const all = rows(a, b);
        const now = at(2000);
        // Each base is settled on its own, with the rows in either order.
        const aFirst = [
            settle(pack, a, now, { nodeArrivals: all }),
            settle(pack, b, now, { nodeArrivals: all }),
        ];
        const rev = all.toReversed();
        const bFirst = [
            settle(pack, b, now, { nodeArrivals: rev }),
            settle(pack, a, now, { nodeArrivals: rev }),
        ];
        expect(aFirst[0].marches).toEqual(bFirst[1].marches);
        expect(aFirst[1].marches).toEqual(bFirst[0].marches);
        // b arrives at 100 and carries 1000 but finds 300: dry at 400, home at 460.
        expect(aFirst[1].marches[0]).toMatchObject({
            result: { gathered: { beta: 300 } },
            returnsAt: at(460),
        });
    });

    it("recalls a gathering march home with what it has so far", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        const mid = settle(pack, a, at(100), { nodeArrivals: rows(a) });
        const back = recallMarch(pack, mid, a.marches[0].id, at(100), "walk", rows(a));
        expect(back.marches[0]).toMatchObject({
            result: { outcome: "gathered", gathered: { beta: 40 } },
            returnsAt: at(160),
        });
        // Others replay the recall from the row: the node is free from 100 with 260 left.
        const s = replayNode(pack, { worldId: "world", nodeId: "node-1" }, rows(back), at(120));
        expect(s.occupant).toBeNull();
        expect(s.left).toBe(260);
        const home = settle(pack, back, at(160), { nodeArrivals: rows(back) });
        expect(beta(home)).toBe(beta(a) + 40);
        // An outbound node march walks back like any other.
        const out = recallMarch(pack, a, a.marches[0].id, at(30), "walk");
        expect(out.marches[0].result).toEqual({ outcome: "recalled" });
    });
});

const stint = (baseId: string, allianceId: string, from: number, to: number | null) => ({
    baseId,
    allianceId,
    joinedAt: at(from),
    leftAt: to === null ? null : at(to),
});

/** Every base settled on its own, reading them in both orders and both row orders. */
const settledBothWays = (cs: Array<Base>, history: Array<Membership>, now: Date) => {
    const all = rows(...cs);
    const allied = alliedBy(history);
    const forward = cs.map((c) => settle(pack, c, now, { nodeArrivals: all, allied }));
    const backward = cs
        .toReversed()
        .map((c) => settle(pack, c, now, { nodeArrivals: all.toReversed(), allied }))
        .toReversed();
    expect(backward).toEqual(forward);
    return forward;
};

describe("alliances at nodes", () => {
    it("lets a march of an allied base find the node occupied", () => {
        const history = [stint("a", "x", 0, null), stint("b", "x", 0, null)];
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 });
        const b = gather(base("b", { "unit-a": 5 }), { "unit-a": 5 }, at(10));
        const s = replayNode(
            pack,
            { worldId: "world", nodeId: "node-1" },
            rows(a, b),
            at(100),
            alliedBy(history)
        );
        expect(s.visits.get(b.marches[0].id)?.result).toEqual({ outcome: "occupied" });
        expect(s.occupant?.marchId).toBe(a.marches[0].id);
        expect(s.defences).toEqual([]);
        const [, bHome] = settledBothWays([a, b], history, at(2000));
        expect(bHome.units).toEqual({ "unit-a": 5 });
        expect(bHome.reports[0].type).toBe("march.occupied");
        // Without the history they fight.
        const apart = replayNode(pack, { worldId: "world", nodeId: "node-1" }, rows(a, b), at(100));
        expect(apart.defences).toHaveLength(1);
    });

    it("still fights other alliances", () => {
        const history = [stint("a", "x", 0, null), stint("b", "y", 0, null)];
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 });
        const b = gather(base("b", { "unit-a": 5 }), { "unit-a": 5 }, at(10));
        const s = replayNode(
            pack,
            { worldId: "world", nodeId: "node-1" },
            rows(a, b),
            at(100),
            alliedBy(history)
        );
        expect(s.occupant?.marchId).toBe(b.marches[0].id);
        expect(s.defences.map((d) => d.attackerMarchId)).toEqual([b.marches[0].id]);
    });

    it("judges each arrival by who is allied when it arrives, whoever is read first", () => {
        // a holds 60–160 and b finds it occupied at 70, as allies. a leaves x at 200; c joins x at
        // 265, after it was sent but before it arrives.
        const history = [
            stint("a", "x", 0, 200),
            stint("b", "x", 0, null),
            stint("c", "x", 265, null),
        ];
        const a1 = gather(base("a", { "unit-a": 3 }, "role-a"), { "unit-a": 1 }, t0, "a1");
        const b = gather(base("b", { "unit-a": 2 }, "role-a"), { "unit-a": 1 }, at(10), "b1");
        // b2 holds from 260; a2 lands at 270, no longer allied, and fights it; c lands at 280,
        // allied with b but not with a2, which now holds the node, so it fights a2.
        const b2 = gather(b, { "unit-a": 1 }, at(200), "b2");
        const a = gather(a1, { "unit-a": 2 }, at(210), "a2");
        const c = gather(base("c", { "unit-a": 1 }), { "unit-a": 1 }, at(220), "c1");
        const s = replayNode(
            pack,
            { worldId: "world", nodeId: "node-1" },
            rows(a, b2, c),
            at(400),
            alliedBy(history)
        );
        expect(s.visits.get("b1")?.result).toEqual({ outcome: "occupied" });
        expect(s.defences.map((d) => [d.marchId, d.attackerMarchId])).toEqual([
            ["b2", "a2"],
            ["a2", "c1"],
        ]);
        const [aEnd, bEnd] = settledBothWays([a, b2, c], history, at(2000));
        expect(aEnd.marches.find((m) => m.id === "a2")?.result?.outcome).toBe("gathered");
        expect(bEnd.reports.map((r) => r.type)).toContain("march.attacked");
    });

    it("lets a base that joins before arriving share the node", () => {
        // c was sent in no alliance, but joined a's before it arrived.
        const history = [stint("a", "x", 0, null), stint("c", "x", 50, null)];
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 });
        const c = gather(base("c", { "unit-a": 5 }), { "unit-a": 5 }, at(10));
        const [, cEnd] = settledBothWays([a, c], history, at(2000));
        expect(cEnd.marches[0].result).toEqual({ outcome: "occupied" });
    });

    it("keeps an arrival's result when a membership changes at that very moment", () => {
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 });
        const b = gather(base("b", { "unit-a": 5 }), { "unit-a": 5 }, at(10));
        const arrival = b.marches[0].arrivesAt.getTime() / 1000 - t0.getTime() / 1000;
        // Read at b's arrival while both are members, then b leaves and c joins at that moment.
        const before = [stint("a", "x", 0, null), stint("b", "x", 0, null)];
        const after = [
            stint("a", "x", 0, null),
            stint("b", "x", 0, arrival),
            stint("c", "x", arrival, null),
        ];
        const seen = settledBothWays([a, b], before, at(arrival));
        expect(seen[1].marches[0].result).toEqual({ outcome: "occupied" });
        expect(settledBothWays([a, b], after, at(arrival))).toEqual(seen);
    });
});
