import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    foundColony,
    marchPhase,
    nodeArrivalOf,
    parseContentPack,
    recallMarch,
    replayNode,
    settle,
    startGather,
    type Colony,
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
    // 1 × 1 colonies keep travel exact: (6, 4) is 6 tiles, 60 s, from node-1 at (6, 10).
    map: { ...load("map.json"), colonySize: 1 },
};
// node-1: 300 beta at 1 per second, back 600 s after it empties. unit-a carries 100.
const pack = parseContentPack(files);

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const colony = (id: string, units: Record<string, number>, role: string | null = null): Colony => ({
    ...foundColony(pack, { id, accountId: id }, t0),
    position: { x: 6, y: 4 },
    units,
    role,
});
let ids = 0;
const gather = (c: Colony, army: Record<string, number>, now = t0, id = `m${++ids}`) =>
    startGather(pack, c, { id, nodeId: "node-1" }, army, now);
const rows = (...cs: Colony[]): NodeArrival[] =>
    cs.flatMap((c) => c.marches.filter((m) => m.nodeId).map((m) => nodeArrivalOf(c.id, m)));
const beta = (c: Colony) => c.resources.beta;

describe("gathering", () => {
    it("rejects an unknown node", () => {
        expect(() =>
            startGather(pack, colony("a", { "unit-a": 1 }), { id: "x", nodeId: "no" }, {}, t0)
        ).toThrow("unknown node");
    });

    it("gathers until full, then carries it home and files a report", () => {
        const a = gather(colony("a", { "unit-a": 2 }), { "unit-a": 2 });
        const m = a.marches[0];
        expect(m.arrivesAt).toEqual(at(60));
        // Capacity 200 at 1 per second: leaves at 260, home at 320.
        const mid = settle(pack, a, at(100), [], new Map(), rows(a));
        expect(marchPhase(mid.marches[0], at(100))).toBe("gathering");
        expect(mid.marches[0].result).toBeNull();
        expect(mid.marches[0].returnsAt).toEqual(at(320));
        // Without node arrivals, a settle leaves a gathering march as it is.
        expect(settle(pack, mid, at(100)).marches[0]).toEqual(mid.marches[0]);

        const home = settle(pack, a, at(320), [], new Map(), rows(a));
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
        const a = gather(colony("a", { "unit-a": 1 }), { "unit-a": 1 });
        // b leaves after a, and takes the 200 a left.
        const b = gather(colony("b", { "unit-a": 5 }), { "unit-a": 5 }, at(200));
        const c = gather(colony("c", { "unit-a": 1 }), { "unit-a": 1 }, at(500));
        const d = gather(colony("d", { "unit-a": 1 }), { "unit-a": 1 }, at(900));
        const all = rows(a, b, c, d);
        const state = replayNode(pack, "node-1", all, at(1000));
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
        const e = gather(colony("e", { "unit-a": 1 }), { "unit-a": 1 }, at(1000));
        const later = replayNode(pack, "node-1", rows(a, b, c, d, e), at(1100));
        expect(later.occupant?.marchId).toBe(e.marches[0].id);
        expect(later.left).toBe(300);
    });

    it("raises capacity and speed with the role's load and gatherSpeed effects", () => {
        // role-a: +150 % load, so one unit-a carries 250, and +100 % speed, 2 per second.
        const a = gather(colony("a", { "unit-a": 1 }, "role-a"), { "unit-a": 1 });
        expect(a.marches[0].gather).toMatchObject({ loadPercent: 150, speedPercent: 100 });
        const s = replayNode(pack, "node-1", rows(a), at(400));
        expect(s.visits.get(a.marches[0].id)).toEqual({
            result: { outcome: "gathered", gathered: { beta: 250 }, losses: {} },
            departsAt: at(60 + 125),
        });
    });

    it("makes a later march fight the occupant: the winner keeps gathering", () => {
        const a = gather(colony("a", { "unit-a": 2 }), { "unit-a": 2 });
        // b arrives at 100, when a carries 40.
        const strong = gather(colony("b", { "unit-a": 10 }), { "unit-a": 10 }, at(40));
        const s = replayNode(pack, "node-1", rows(a, strong), at(100));
        expect(s.visits.get(a.marches[0].id)).toMatchObject({
            result: { outcome: "gathered", gathered: {}, losses: { "unit-a": 2 } },
            departsAt: at(100),
        });
        expect(s.occupant?.marchId).toBe(strong.marches[0].id);
        // A win leaves no defender standing, so a has no survivors to carry its 40 home.
        const aHome = settle(pack, a, at(160), [], new Map(), rows(a, strong));
        expect(aHome.marches[0].returned).toBe(true);
        expect(beta(aHome)).toBe(beta(a));

        const weak = gather(colony("b", { "unit-a": 1 }), { "unit-a": 1 }, at(40));
        const s2 = replayNode(pack, "node-1", rows(a, weak), at(400));
        expect(s2.visits.get(weak.marches[0].id)?.result).toMatchObject({
            outcome: "fought",
            winner: "defender",
        });
        // a keeps the 40 it had and fills up with its survivors.
        const kept = s2.visits.get(a.marches[0].id)!.result;
        expect(kept).toMatchObject({ outcome: "gathered" });
        const bHome = settle(pack, weak, at(160), [], new Map(), rows(a, weak));
        expect(bHome.units).toEqual({ "unit-a": 0 });
        expect(bHome.reports[0].type).toBe("march.fought");
    });

    it("files the holder a march.attacked report for each fight, once", () => {
        const a = gather(colony("a", { "unit-a": 2 }), { "unit-a": 2 });
        const weak = gather(colony("b", { "unit-a": 1 }), { "unit-a": 1 }, at(40), "w1");
        const strong = gather(colony("c", { "unit-a": 10 }), { "unit-a": 10 }, at(100), "s1");
        // weak loses at 100; strong wins at 160, when a carries 100 it can no longer carry.
        const all = rows(a, weak, strong);
        const mid = settle(pack, a, at(120), [], new Map(), all);
        expect(mid.reports).toEqual([
            expect.objectContaining({
                id: "w1",
                type: "march.attacked",
                at: at(100),
                payload: expect.objectContaining({
                    marchId: a.marches[0].id,
                    attackerColonyId: "b",
                    nodeId: "node-1",
                    result: expect.objectContaining({ outcome: "fought", winner: "defender" }),
                    lost: {},
                }),
            }),
        ]);
        // Read and settled again while still gathering: the report isn't filed twice or reset.
        const read = { ...mid, reports: mid.reports.map((r) => ({ ...r, read: true })) };
        expect(settle(pack, read, at(130), [], new Map(), all).reports).toEqual(read.reports);

        const end = settle(pack, read, at(400), [], new Map(), all);
        expect(end.reports.map((r) => [r.id, r.type])).toEqual([
            ["w1", "march.attacked"],
            ["s1", "march.attacked"],
            [a.marches[0].id, "march.gathered"],
        ]);
        expect(end.reports[1]).toMatchObject({
            at: at(160),
            payload: { attackerColonyId: "c", result: { winner: "attacker" }, lost: { beta: 100 } },
        });
        // Whichever colony is read first, and in whichever row order, a ends the same.
        const fresh = settle(pack, a, at(400), [], new Map(), all.toReversed());
        expect(fresh.reports.map((r) => r.payload)).toEqual(end.reports.map((r) => r.payload));
        expect(settle(pack, strong, at(400), [], new Map(), all).marches).toEqual(
            settle(pack, strong, at(400), [], new Map(), all.toReversed()).marches
        );
    });

    it("lets an allied march find the node occupied instead of fighting", () => {
        // role-a grants a second march.
        const a = gather(colony("a", { "unit-a": 3 }, "role-a"), { "unit-a": 1 });
        const a2 = gather(a, { "unit-a": 2 }, at(10));
        const s = replayNode(pack, "node-1", rows(a2), at(100));
        expect(s.visits.get(a2.marches[1].id)?.result).toEqual({ outcome: "occupied" });
        expect(s.occupant?.marchId).toBe(a2.marches[0].id);
    });

    it("gives the same results whichever colony is read first", () => {
        const a = gather(colony("a", { "unit-a": 2 }), { "unit-a": 2 });
        const b = gather(colony("b", { "unit-a": 10 }), { "unit-a": 10 }, at(40));
        const all = rows(a, b);
        const now = at(2000);
        // Each colony is settled on its own, with the rows in either order.
        const aFirst = [
            settle(pack, a, now, [], new Map(), all),
            settle(pack, b, now, [], new Map(), all),
        ];
        const rev = all.toReversed();
        const bFirst = [
            settle(pack, b, now, [], new Map(), rev),
            settle(pack, a, now, [], new Map(), rev),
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
        const a = gather(colony("a", { "unit-a": 2 }), { "unit-a": 2 });
        const mid = settle(pack, a, at(100), [], new Map(), rows(a));
        const back = recallMarch(pack, mid, a.marches[0].id, at(100), "walk", rows(a));
        expect(back.marches[0]).toMatchObject({
            result: { outcome: "gathered", gathered: { beta: 40 } },
            returnsAt: at(160),
        });
        // Others replay the recall from the row: the node is free from 100 with 260 left.
        const s = replayNode(pack, "node-1", rows(back), at(120));
        expect(s.occupant).toBeNull();
        expect(s.left).toBe(260);
        const home = settle(pack, back, at(160), [], new Map(), rows(back));
        expect(beta(home)).toBe(beta(a) + 40);
        // An outbound node march walks back like any other.
        const out = recallMarch(pack, a, a.marches[0].id, at(30), "walk");
        expect(out.marches[0].result).toEqual({ outcome: "recalled" });
    });
});
