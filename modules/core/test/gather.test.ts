import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    foundBase,
    gatheringEndsAt,
    isHeld,
    landAtNode,
    leaveNode,
    LAST_TIME,
    leftInNode,
    marchLosses,
    marchPhase,
    parseContentPack,
    recallMarch,
    sameBase,
    settle,
    startGather,
    type Base,
    type ContentPack,
    type HeldNode,
    type MapPointState,
    type Membership,
    type NodeVisitor,
} from "../src/index.js";
import { NodeScene } from "./node-landings.js";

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
const beta = (c: Base) => c.resources.beta;
/** The bases, whose marches meet at the nodes. */
const scene = (bases: Array<Base>, history: Array<Membership> = []) =>
    new NodeScene(pack, bases, { history });
const marchOf = (nodes: NodeScene, baseId: string, index = 0) => nodes.base(baseId).marches[index];
function heldNode(state: MapPointState | null): HeldNode {
    if (!isHeld(state)) {
        throw new Error("nobody holds the node");
    }
    return state;
}
/** When the march left its node or came to an end there: one leg before it is home. */
const leftAt = ({ startedAt, arrivesAt, returnsAt }: Base["marches"][number]) =>
    new Date(returnsAt.getTime() - (arrivesAt.getTime() - startedAt.getTime()));

describe("gathering", () => {
    it("rejects an unknown node", () => {
        expect(() =>
            startGather(pack, base("a", { "unit-a": 1 }), { id: "x", nodeId: "no" }, {}, t0)
        ).toThrow("unknown node");
    });

    it("gathers until full, then carries it home and files a report", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        const nodes = scene([a]);
        expect(a.marches[0].arrivesAt).toEqual(at(60));
        // Capacity 200 at 1 per second: leaves at 260, home at 320.
        const mid = nodes.runTo(at(100)).base("a");
        expect(marchPhase(mid.marches[0], at(100))).toBe("gathering");
        expect(mid.marches[0].result).toBeNull();
        expect(mid.marches[0].returnsAt).toEqual(at(320));
        expect(nodes.node()).toMatchObject({ left: 300, holder: { marchId: a.marches[0].id } });
        // A settle by itself leaves a gathering march as it is.
        expect(settle(pack, mid, at(101)).marches[0]).toEqual(mid.marches[0]);

        const home = nodes.runTo(at(320)).base("a");
        expect(home.marches[0]).toMatchObject({
            result: { outcome: "gathered", gathered: { beta: 200 }, losses: {} },
            returnsAt: at(320),
            returned: true,
        });
        expect(nodes.node()).toEqual({ asOf: at(260), backAt: null, left: 100, holder: null });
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
        const nodes = scene([a, b, c, d]).runTo(at(1000));
        expect(marchOf(nodes, "a").result).toMatchObject({ gathered: { beta: 100 } });
        expect(leftAt(marchOf(nodes, "a"))).toEqual(at(160));
        // b arrives at 260 and empties the node at 460; it refills at 1060.
        expect(marchOf(nodes, "b").result).toMatchObject({ gathered: { beta: 200 } });
        expect(leftAt(marchOf(nodes, "b"))).toEqual(at(460));
        expect(marchOf(nodes, "c").result).toEqual({ outcome: "no-target" });
        const [node] = pack.map.nodes;
        expect(nodes.node()).toEqual({ asOf: at(460), backAt: at(1060), left: null, holder: null });
        expect(leftInNode(node, nodes.node(), at(1059))).toBe(0);
        expect(leftInNode(node, nodes.node(), at(1060))).toBe(300);
        // d arrives at 960, still too early.
        expect(marchOf(nodes, "d").result).toEqual({ outcome: "no-target" });
        // e arrives exactly when it is back.
        nodes.put(gather(base("e", { "unit-a": 1 }), { "unit-a": 1 }, at(1000)));
        nodes.runTo(at(1100));
        expect(nodes.node()).toMatchObject({
            left: 300,
            holder: { marchId: marchOf(nodes, "e").id },
        });
    });

    it("raises capacity and speed with the role's load and gatherSpeed effects", () => {
        // role-a: +150 % load, so one unit-a carries 250, and +100 % speed, 2 per second.
        const a = gather(base("a", { "unit-a": 1 }, "role-a"), { "unit-a": 1 });
        expect(a.marches[0].gather).toMatchObject({ loadPercent: 150, speedPercent: 100 });
        const nodes = scene([a]).runTo(at(400));
        expect(marchOf(nodes, "a").result).toEqual({
            outcome: "gathered",
            gathered: { beta: 250 },
            losses: {},
        });
        expect(leftAt(marchOf(nodes, "a"))).toEqual(at(60 + 125));
    });

    it("makes a later march fight the occupant: the winner keeps gathering", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        // b arrives at 100, when a carries 40.
        const strong = gather(base("b", { "unit-a": 10 }), { "unit-a": 10 }, at(40));
        const taken = scene([a, strong]).runTo(at(100));
        expect(marchOf(taken, "a").result).toMatchObject({
            outcome: "gathered",
            gathered: {},
            losses: { "unit-a": 2 },
        });
        expect(leftAt(marchOf(taken, "a"))).toEqual(at(100));
        expect(taken.node()).toMatchObject({
            left: 300,
            holder: { marchId: strong.marches[0].id },
        });
        // A win leaves no defender standing, so a has no survivors to carry its 40 home.
        const aHome = taken.runTo(at(160)).base("a");
        expect(aHome.marches[0].returned).toBe(true);
        expect(beta(aHome)).toBe(beta(a));

        const weak = gather(base("b", { "unit-a": 1 }), { "unit-a": 1 }, at(40));
        const kept = scene([a, weak]).runTo(at(160));
        expect(marchOf(kept, "b").result).toMatchObject({ outcome: "fought", winner: "defender" });
        expect(kept.base("b").units).toEqual({ "unit-a": 0 });
        expect(kept.base("b").reports[0].type).toBe("march.fought");
        // a keeps the 40 it had and fills up with its survivors.
        kept.runTo(at(400));
        const losses = marchLosses(marchOf(kept, "a"));
        expect(marchOf(kept, "a").result).toMatchObject({
            outcome: "gathered",
            gathered: { beta: 100 * (2 - losses["unit-a"]) },
        });
    });

    it("ends the gathering sooner once a fight leaves fewer to carry it", () => {
        const a = gather(base("a", { "unit-a": 3 }), { "unit-a": 3 });
        const raider = gather(base("b", { "unit-a": 2 }), { "unit-a": 2 }, at(40));
        const nodes = scene([a, raider]).runTo(at(99));
        expect(marchOf(nodes, "a").returnsAt).toEqual(at(60 + 300 + 60));

        nodes.runTo(at(100));

        const losses = marchLosses(marchOf(nodes, "a"));
        expect(losses["unit-a"]).toBeGreaterThan(0);
        // It carries 100 for each that is left, and gathers 1 per second since 60.
        const endsAt = at(60 + 100 * (3 - losses["unit-a"]));
        expect(gatheringEndsAt(heldNode(nodes.node()))).toEqual(endsAt);
        expect(marchOf(nodes, "a").returnsAt).toEqual(new Date(endsAt.getTime() + 60_000));
        nodes.runTo(endsAt);
        expect(marchOf(nodes, "a").result).toMatchObject({ outcome: "gathered", losses });
        expect(nodes.node()).toMatchObject({ asOf: endsAt, holder: null });
    });

    it("files the holder a march.attacked report for each fight, once", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        const weak = gather(base("b", { "unit-a": 1 }), { "unit-a": 1 }, at(40), "w1");
        const strong = gather(base("c", { "unit-a": 10 }), { "unit-a": 10 }, at(100), "s1");
        // weak loses at 100; strong wins at 160, when a carries 100 it can no longer carry.
        const nodes = scene([strong, weak, a]).runTo(at(120));
        expect(nodes.base("a").reports).toEqual([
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

        const { reports } = nodes.runTo(at(400)).base("a");
        expect(reports.map((r) => [r.id, r.type])).toEqual([
            ["w1", "march.attacked"],
            ["s1", "march.attacked"],
            [a.marches[0].id, "march.gathered"],
        ]);
        expect(reports[1]).toMatchObject({
            at: at(160),
            payload: { attackerBaseId: "c", result: { winner: "attacker" }, lost: { beta: 100 } },
        });
    });

    it("lets an allied march find the node occupied instead of fighting", () => {
        // role-a grants a second march.
        const a = gather(base("a", { "unit-a": 3 }, "role-a"), { "unit-a": 1 });
        const a2 = gather(a, { "unit-a": 2 }, at(10));
        const nodes = scene([a2]).runTo(at(100));
        expect(marchOf(nodes, "a", 1).result).toEqual({ outcome: "occupied" });
        // Nothing that is sent now can arrive before that visit.
        expect(nodes.node()).toMatchObject({
            asOf: at(70),
            holder: { marchId: a2.marches[0].id, since: at(60) },
        });
    });

    it("lets a march that leaves at the moment another one arrives be gone before it", () => {
        // a is full at 160, when b arrives.
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 });
        const b = gather(base("b", { "unit-a": 5 }), { "unit-a": 5 }, at(100));
        const nodes = scene([a, b]).runTo(at(160));
        expect(marchOf(nodes, "a").result).toMatchObject({ gathered: { beta: 100 }, losses: {} });
        expect(nodes.base("a").reports).toEqual([]);
        expect(nodes.node()).toMatchObject({ left: 200, holder: { baseId: "b" } });
    });

    it("goes by the march's id when two arrive at the same instant", () => {
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 }, t0, "m-2");
        const b = gather(base("b", { "unit-a": 1 }), { "unit-a": 1 }, t0, "m-1");
        const nodes = scene([a, b]).runTo(at(60));
        const attacked = nodes.base("b").reports.map(({ id, type }) => [id, type]);
        expect(attacked).toEqual([["m-2", "march.attacked"]]);
        expect(nodes.base("a").reports).toEqual([]);
    });

    it("recalls a gathering march home with what it has so far", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        const nodes = scene([a]);
        nodes.recall("a", a.marches[0].id, at(100));
        expect(marchOf(nodes, "a")).toMatchObject({
            result: { outcome: "gathered", gathered: { beta: 40 } },
            returnsAt: at(160),
        });
        // The node is free from 100 with 260 left.
        expect(nodes.node()).toEqual({ asOf: at(100), backAt: null, left: 260, holder: null });
        expect(beta(nodes.runTo(at(160)).base("a"))).toBe(beta(a) + 40);
        // An outbound node march walks back like any other.
        const out = recallMarch(pack, a, a.marches[0].id, at(30), "walk");
        expect(out.marches[0].result).toEqual({ outcome: "recalled" });
    });

    it("brings a gathering march home at once in instant mode", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        const nodes = scene([a]).runTo(at(100));
        const { result } = leaveNode(heldNode(nodes.node()), at(100));
        const home = recallMarch(
            pack,
            nodes.base("a"),
            a.marches[0].id,
            at(100),
            "instant",
            result
        );
        expect(home.marches[0]).toMatchObject({ returned: true, returnsAt: at(100) });
        expect(beta(home)).toBe(beta(a) + 40);
    });
});

const visitor = (marchId: string, army: Record<string, number>): NodeVisitor => ({
    marchId,
    baseId: `base of ${marchId}`,
    army,
    modifiers: [],
    loadPercent: 0,
    speedPercent: 0,
});

const land = (by: ContentPack, state: Parameters<typeof landAtNode>[2], count: number, s: number) =>
    landAtNode(by, "node-1", state, visitor(`m-${s}`, { "unit-a": count }), {
        at: at(s),
        allied: sameBase,
        endId: `end-${s}`,
    });
/** node-1 with other numbers, and unit-a with another load. */
const patched = (node: object, unitLoad = 100): ContentPack => ({
    ...pack,
    units: pack.units.map((unit) =>
        unit.stats ? { ...unit, stats: { ...unit.stats, load: unitLoad } } : unit
    ),
    map: { ...pack.map, nodes: pack.map.nodes.map((each) => ({ ...each, ...node })) },
});

describe("a pack that changes while somebody gathers", () => {
    const gone: ContentPack = { ...pack, map: { ...pack.map, nodes: [] } };
    const later = patched({ ratePerHour: 1, amount: 5, respawnSeconds: 1, resource: "alpha" }, 1);

    it("lets the holder go on by the pack it took the node with, also through a fight", () => {
        const taken = heldNode(land(pack, null, 3, 0).state);
        expect(gatheringEndsAt(taken)).toEqual(at(300));

        const { state, defence } = land(later, taken, 2, 250);

        const held = heldNode(state);
        const { capacity, survivors } = held.holder;
        expect(capacity).toBe(100 * survivors["unit-a"]);
        // It can't carry all of the 250 it had any more, and is full.
        expect(defence).toMatchObject({ lost: { beta: 250 - capacity } });
        expect(gatheringEndsAt(held)).toEqual(at(250));
        expect(leaveNode(held, at(250)).result).toMatchObject({ gathered: { beta: capacity } });
    });

    it("empties the node for as long as its last holder's pack said", () => {
        const taken = heldNode(land(pack, null, 3, 0).state);
        const { state } = leaveNode(taken, at(300));
        expect(state).toEqual({ asOf: at(300), backAt: at(900), left: null, holder: null });
        // From then on it is what the pack of the moment says.
        expect(land(later, state, 1, 899).result).toEqual({ outcome: "no-target" });
        const next = land(later, state, 1, 900).state;
        expect(next).toMatchObject({ left: 5, holder: { resource: "alpha", ratePerHour: 1 } });
    });

    it("keeps what is left in a node that was left partly full", () => {
        const taken = heldNode(land(pack, null, 3, 0).state);
        const { state } = leaveNode(taken, at(100));
        expect(land(patched({ amount: 5000 }), state, 1, 200).state).toMatchObject({ left: 200 });
    });

    it("disturbs no holder on a node that isn't in the pack, and has it as it was once back", () => {
        const taken = land(pack, null, 3, 0).state;
        const visit = land(gone, taken, 9, 50);
        expect(visit).toEqual({
            state: null,
            result: { outcome: "no-target" },
            defence: null,
            beaten: null,
        });
        expect(land(pack, taken, 9, 50).state).toMatchObject({ holder: { marchId: "m-50" } });
        expect(land(gone, null, 1, 0)).toMatchObject({ state: null });
    });
});

describe("a holder", () => {
    it("with nothing that can carry is done at once, and leaves nothing behind", () => {
        const taken = landAtNode(
            pack,
            "node-1",
            null,
            { ...visitor("m", { "unit-a": 1 }), loadPercent: -100 },
            {
                at: at(0),
                allied: sameBase,
                endId: "end",
            }
        ).state;
        expect(gatheringEndsAt(heldNode(taken))).toEqual(at(0));
        expect(leaveNode(heldNode(taken), at(0))).toMatchObject({
            state: { left: 300, holder: null },
            result: { gathered: {} },
        });
    });

    it("on a node that yields next to nothing is home at the last moment there is", () => {
        const barren = patched({ ratePerHour: 1e-12 });
        const sent = startGather(
            barren,
            base("a", { "unit-a": 1 }),
            { id: "m", nodeId: "node-1" },
            { "unit-a": 1 },
            t0
        );
        const nodes = new NodeScene(barren, [sent]).runTo(at(60));
        expect(marchOf(nodes, "a").returnsAt).toEqual(LAST_TIME);
    });

    it("has gathered nothing by a clock that hasn't reached its arrival", () => {
        const a = gather(base("a", { "unit-a": 2 }), { "unit-a": 2 });
        const nodes = scene([a]).runTo(at(60));
        expect(leaveNode(heldNode(nodes.node()), at(58))).toMatchObject({
            state: { left: 300 },
            result: { gathered: {} },
        });
    });
});

const stint = (baseId: string, allianceId: string, from: number, to: number | null) => ({
    baseId,
    allianceId,
    joinedAt: at(from),
    leftAt: to === null ? null : at(to),
});

describe("alliances at nodes", () => {
    it("lets a march of an allied base find the node occupied", () => {
        const history = [stint("a", "x", 0, null), stint("b", "x", 0, null)];
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 });
        const b = gather(base("b", { "unit-a": 5 }), { "unit-a": 5 }, at(10));
        const nodes = scene([a, b], history).runTo(at(100));
        expect(marchOf(nodes, "b").result).toEqual({ outcome: "occupied" });
        expect(nodes.node()?.holder?.marchId).toBe(a.marches[0].id);
        expect(nodes.base("a").reports).toEqual([]);
        const bHome = nodes.runTo(at(2000)).base("b");
        expect(bHome.units).toEqual({ "unit-a": 5 });
        expect(bHome.reports[0].type).toBe("march.occupied");
        // Without the history they fight.
        expect(scene([a, b]).runTo(at(100)).base("a").reports).toHaveLength(1);
    });

    it("still fights other alliances", () => {
        const history = [stint("a", "x", 0, null), stint("b", "y", 0, null)];
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 });
        const b = gather(base("b", { "unit-a": 5 }), { "unit-a": 5 }, at(10));
        const nodes = scene([a, b], history).runTo(at(100));
        expect(nodes.node()?.holder?.marchId).toBe(b.marches[0].id);
        expect(nodes.base("a").reports.map(({ id }) => id)).toEqual([b.marches[0].id]);
    });

    it("judges each arrival by who is allied when it arrives", () => {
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
        const nodes = scene([a1, b, base("c", { "unit-a": 1 })], history);
        for (const [id, count, seconds, marchId] of [
            ["b", 1, 200, "b2"],
            ["a", 2, 210, "a2"],
            ["c", 1, 220, "c1"],
        ] as const) {
            const sender = nodes.runTo(at(seconds)).base(id);
            nodes.put(gather(sender, { "unit-a": count }, at(seconds), marchId));
        }
        nodes.runTo(at(400));
        expect(marchOf(nodes, "b").result).toEqual({ outcome: "occupied" });
        const attacked = (id: string) =>
            nodes
                .base(id)
                .reports.flatMap(({ type, id: attackerMarchId, payload }) =>
                    type === "march.attacked" ? [[payload.marchId, attackerMarchId]] : []
                );
        expect(attacked("b")).toEqual([["b2", "a2"]]);
        expect(attacked("a")).toEqual([["a2", "c1"]]);
        const a2 = nodes
            .runTo(at(2000))
            .base("a")
            .marches.find((m) => m.id === "a2");
        expect(a2?.result?.outcome).toBe("gathered");
    });

    it("lets a base that joins before arriving share the node", () => {
        // c was sent in no alliance, but joined a's before it arrived.
        const history = [stint("a", "x", 0, null), stint("c", "x", 50, null)];
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 });
        const c = gather(base("c", { "unit-a": 5 }), { "unit-a": 5 }, at(10));
        const nodes = scene([a, c], history).runTo(at(2000));
        expect(marchOf(nodes, "c").result).toEqual({ outcome: "occupied" });
    });

    it("counts a membership that changes at that very moment from after the arrival on", () => {
        const a = gather(base("a", { "unit-a": 1 }), { "unit-a": 1 });
        const b = gather(base("b", { "unit-a": 5 }), { "unit-a": 5 }, at(10));
        const arrival = (b.marches[0].arrivesAt.getTime() - t0.getTime()) / 1000;
        const leaving = [stint("a", "x", 0, null), stint("b", "x", 0, arrival)];
        const joining = [stint("a", "x", 0, null), stint("b", "x", arrival, null)];
        const visit = (history: Array<Membership>) =>
            marchOf(scene([a, b], history).runTo(at(arrival)), "b").result;
        expect(visit(leaving)).toEqual({ outcome: "occupied" });
        // It fought and holds the node now.
        expect(visit(joining)).toBeNull();
    });
});
