import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    attackOf,
    foundColony,
    hospitalFor,
    nodeArrivalOf,
    parseContentPack,
    resolveCombat,
    setFormation,
    settle,
    settleWith,
    startAttack,
    startGather,
    startMarch,
    type Army,
    type Colony,
    type MarchResult,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const packWith = (capacity: number, woundedPercent: number) =>
    parseContentPack({
        resources: load("resources.json"),
        // The fixture's hospital, built, with the numbers under test.
        buildings: [
            ...load("buildings.json").filter((b: { id: string }) => b.id !== "hospital"),
            {
                id: "hospital",
                startingLevel: 1,
                levels: [{ buildSeconds: 0, hospital: { capacity, woundedPercent } }],
            },
        ],
        units: load("units.json"),
        encounters: load("encounters.json"),
        items: load("items.json"),
        map: { ...load("map.json"), colonySize: 1 },
    });

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const fought = (r: MarchResult | null | undefined) => {
    if (r?.outcome !== "fought") {
        throw new Error(`expected a fight, got ${JSON.stringify(r)}`);
    }
    return r;
};
const colony = (pack: ReturnType<typeof packWith>, id: string, y: number, units: Army): Colony => ({
    ...foundColony(pack, { id, accountId: id }, t0),
    position: { x: 10, y },
    units,
});

describe("hospitals", () => {
    it("sums every building's capacity and caps the percent at 100", () => {
        const pack = packWith(7, 60);
        expect(hospitalFor(pack, { hospital: 1 })).toEqual({ capacity: 7, woundedPercent: 60 });
        expect(hospitalFor(pack, { hospital: 0 })).toEqual({ capacity: 0, woundedPercent: 0 });
    });

    it("brings a march's wounded home at returnsAt, up to capacity; the rest die", () => {
        // spawn-2 (5 unit-a) 6 tiles from (10, 4): back by 1000 s.
        const army = { "unit-a": 6 };
        const lost = resolveCombat(packWith(0, 0), army, { "unit-a": 5 }).attackerLosses["unit-a"];
        expect(lost).toBeGreaterThan(2);

        const roomy = packWith(100, 100);
        const sent = startMarch(
            roomy,
            colony(roomy, "c1", 4, army),
            { id: "m1", spawnId: "spawn-2" },
            army,
            t0
        );
        expect(settle(roomy, sent, at(60)).wounded).toEqual({});
        const home = settle(roomy, sent, at(1000));
        expect(home.wounded).toEqual({ "unit-a": lost });
        expect(home.reports.at(-1)?.payload.wounded).toEqual({ "unit-a": lost });

        const small = packWith(2, 100);
        const c = startMarch(
            small,
            colony(small, "c1", 4, army),
            { id: "m1", spawnId: "spawn-2" },
            army,
            t0
        );
        expect(settle(small, c, at(1000)).wounded).toEqual({ "unit-a": 2 });

        const half = packWith(100, 50);
        const h = startMarch(
            half,
            colony(half, "c1", 4, army),
            { id: "m1", spawnId: "spawn-2" },
            army,
            t0
        );
        expect(settle(half, h, at(1000)).wounded).toEqual({ "unit-a": Math.floor(lost / 2) });
    });

    it("wounds the garrison's losses when an attack lands", async () => {
        const pack = packWith(100, 50);
        const world = new Map<string, Colony>();
        world.set("a", colony(pack, "a", 0, { "unit-a": 6 }));
        const b = colony(pack, "b", 6, { "unit-a": 4 });
        world.set("b", setFormation(pack, b, 0, { army: { "unit-a": 4 }, defends: true }, t0));
        const src = {
            colony: async (id: string) => world.get(id) ?? null,
            spawnArrivals: async () => [],
            attackResult: async () => null,
        };
        const sent = startAttack(
            pack,
            world.get("a")!,
            { id: "m1", target: world.get("b")! },
            { "unit-a": 6 },
            t0
        );
        world.set("a", sent);
        world.set("b", { ...world.get("b")!, incoming: [attackOf(pack, sent, sent.marches[0])] });

        const landed = await settleWith(pack, src, world.get("b")!, at(60));
        const lost = fought(landed.incoming[0].result).defenderLosses["unit-a"];
        expect(lost).toBeGreaterThan(1);
        expect(landed.wounded).toEqual({ "unit-a": Math.floor(lost / 2) });
        expect(landed.units["unit-a"]).toBe(4 - lost);
        expect(landed.reports.at(-1)?.payload.wounded).toEqual({ "unit-a": Math.floor(lost / 2) });
    });

    it("wounds a beaten gatherer from the node's replayed rows", () => {
        const pack = packWith(100, 100);
        const at6 = (id: string, units: Army) => ({
            ...colony(pack, id, 4, units),
            position: { x: 6, y: 4 },
        });
        const a = startGather(
            pack,
            at6("a", { "unit-a": 1 }),
            { id: "m1", nodeId: "node-1" },
            { "unit-a": 1 },
            t0
        );
        const b = startGather(
            pack,
            at6("b", { "unit-a": 3 }),
            { id: "m2", nodeId: "node-1" },
            { "unit-a": 3 },
            at(10)
        );
        const rows = [a, b].flatMap((c) => c.marches.map((m) => nodeArrivalOf(c.id, m)));
        // b lands at 70 and beats a's lone unit-a, which is wounded when it gets home at 130.
        const holder = settle(pack, a, at(1000), [], new Map(), rows);
        expect(holder.wounded).toEqual({ "unit-a": 1 });
        // b won without a loss and gathers on; it has nothing to wound.
        const winner = settle(pack, b, at(1000), [], new Map(), rows);
        expect(winner.marches[0].result).toMatchObject({
            outcome: "gathered",
            losses: { "unit-a": 0 },
        });
        expect(winner.wounded).toEqual({});
    });

    it("keeps every loss permanent without a hospital", () => {
        const pack = packWith(0, 0);
        const army = { "unit-a": 6 };
        const sent = startMarch(
            pack,
            colony(pack, "c1", 4, army),
            { id: "m1", spawnId: "spawn-2" },
            army,
            t0
        );
        expect(settle(pack, sent, at(1000)).wounded).toEqual({});
    });
});
