import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    admitWoundedByOwner,
    attackOf,
    foundBase,
    hospitalFor,
    nodeArrivalOf,
    parseContentPack,
    resolveCombat,
    setFormation,
    settle,
    settleWith,
    startAttack,
    startGather,
    startHeal,
    DomainError,
    startMarch,
    useItem,
    type Army,
    type Base,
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
        map: { ...load("map.json"), baseSize: 1 },
    });

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const fought = (r: MarchResult | null | undefined) => {
    if (r?.outcome !== "fought") {
        throw new Error(`expected a fight, got ${JSON.stringify(r)}`);
    }
    return r;
};
const base = (pack: ReturnType<typeof packWith>, id: string, y: number, units: Army): Base => ({
    ...foundBase(pack, { id, accountId: id }, t0),
    position: { x: 10, y },
    units,
});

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

describe("hospitals", () => {
    it("sums every building's capacity and caps the percent at 100", () => {
        const pack = packWith(7, 60);
        expect(hospitalFor(pack, { hospital: [1] })).toEqual({ capacity: 7, woundedPercent: 60 });
        expect(hospitalFor(pack, { hospital: [0] })).toEqual({ capacity: 0, woundedPercent: 0 });
    });

    it("admits each owner's rally losses when they reach their own hospital", () => {
        const pack = packWith(4, 50);
        const leader = base(pack, "leader", 4, {});
        const joiner = { ...base(pack, "joiner", 5, {}), wounded: { "unit-a": 2 } };
        const { attackerLossesByOwner } = resolveCombat(
            pack,
            {
                leaderBaseId: leader.id,
                participants: {
                    [leader.id]: { army: { "unit-a": 3 } },
                    [joiner.id]: { army: { "unit-a": 6 } },
                },
            },
            { "unit-a": 30 }
        );

        const leaderReturn = admitWoundedByOwner(pack, [leader], attackerLossesByOwner);
        expect(leaderReturn).toEqual({
            leader: { base: { ...leader, wounded: { "unit-a": 1 } }, admitted: { "unit-a": 1 } },
        });
        const joinerReturn = admitWoundedByOwner(pack, [joiner], attackerLossesByOwner);
        expect(joinerReturn).toEqual({
            joiner: { base: { ...joiner, wounded: { "unit-a": 4 } }, admitted: { "unit-a": 2 } },
        });
        expect(joiner.wounded).toEqual({ "unit-a": 2 });
    });

    it("brings a march's wounded home at returnsAt, up to capacity; the rest die", () => {
        // spawn-2 (5 unit-a) 6 tiles from (10, 4): back by 1000 s.
        const army = { "unit-a": 6 };
        const lost = resolveCombat(packWith(0, 0), army, { "unit-a": 5 }).attackerLosses["unit-a"];
        expect(lost).toBeGreaterThan(2);

        const roomy = packWith(100, 100);
        const sent = startMarch(
            roomy,
            base(roomy, "c1", 4, army),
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
            base(small, "c1", 4, army),
            { id: "m1", spawnId: "spawn-2" },
            army,
            t0
        );
        expect(settle(small, c, at(1000)).wounded).toEqual({ "unit-a": 2 });

        const half = packWith(100, 50);
        const h = startMarch(
            half,
            base(half, "c1", 4, army),
            { id: "m1", spawnId: "spawn-2" },
            army,
            t0
        );
        expect(settle(half, h, at(1000)).wounded).toEqual({ "unit-a": Math.floor(lost / 2) });
    });

    it("wounds the garrison's losses when an attack lands", async () => {
        const pack = packWith(100, 50);
        const world = new Map<string, Base>();
        world.set("a", base(pack, "a", 0, { "unit-a": 6 }));
        const b = base(pack, "b", 6, { "unit-a": 4 });
        world.set("b", setFormation(pack, b, 0, { army: { "unit-a": 4 }, defends: true }, t0));
        const src = {
            base: async (id: string) => world.get(id) ?? null,
            spawnArrivals: async () => [],
            transferArrivals: async () => [],
            scouts: { arrivals: async () => [], result: async () => null },
            rallies: async () => [],
            attackResult: async () => null,
            memberships: async () => [],
            eventSchedules: async () => [],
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
            ...base(pack, id, 4, units),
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
        const holder = settle(pack, a, at(1000), { nodeArrivals: rows });
        expect(holder.wounded).toEqual({ "unit-a": 1 });
        // b won without a loss and gathers on; it has nothing to wound.
        const winner = settle(pack, b, at(1000), { nodeArrivals: rows });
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
            base(pack, "c1", 4, army),
            { id: "m1", spawnId: "spawn-2" },
            army,
            t0
        );
        expect(settle(pack, sent, at(1000)).wounded).toEqual({});
    });
});

describe("healing", () => {
    const pack = packWith(10, 100);
    const hurt = (wounded: Army): Base => ({ ...base(pack, "c1", 4, {}), wounded });

    it("costs half of trainCost and trainSeconds by default, and returns the units lazily", () => {
        const def = pack.units.find((u) => u.id === "unit-a")!;
        const c = hurt({ "unit-a": 3 });
        const healing = startHeal(pack, c, { id: "job", unitId: "unit-a", count: 2 }, t0);
        expect(healing.wounded).toEqual({ "unit-a": 1 });
        for (const [rid, n] of Object.entries(def.trainCost)) {
            expect(healing.resources[rid]).toBe(c.resources[rid] - Math.ceil(n * 2 * 0.5));
        }
        const seconds = Math.ceil(def.trainSeconds * 2 * 0.5);
        expect(healing.healQueue).toEqual([
            { id: "job", unitId: "unit-a", count: 2, startedAt: t0, endsAt: at(seconds) },
        ]);
        expect(settle(pack, healing, at(seconds - 1)).units).toEqual({});
        const done = settle(pack, healing, at(seconds));
        expect(done.units).toEqual({ "unit-a": 2 });
        expect(done.healQueue).toEqual([]);
    });

    it("keeps healing units in the hospital until they are done", () => {
        const small = packWith(3, 100);
        const army = { "unit-a": 6 };
        const job = { id: "job", unitId: "unit-a", count: 3, startedAt: t0, endsAt: at(5000) };
        const c = { ...base(small, "c1", 4, army), healQueue: [job] };
        const sent = startMarch(small, c, { id: "m1", spawnId: "spawn-2" }, army, t0);
        // The march's losses find the hospital full of healing units, so they all die.
        expect(settle(small, sent, at(1000)).wounded).toEqual({});
    });

    it("refuses a second job, too few wounded and bad input", () => {
        const c = hurt({ "unit-a": 2 });
        expect(code(() => startHeal(pack, c, { id: "job", unitId: "unit-a", count: 3 }, t0))).toBe(
            "INSUFFICIENT_WOUNDED"
        );
        expect(code(() => startHeal(pack, c, { id: "job", unitId: "nope", count: 1 }, t0))).toBe(
            "UNKNOWN_UNIT"
        );
        expect(code(() => startHeal(pack, c, { id: "job", unitId: "unit-a", count: 0 }, t0))).toBe(
            "INVALID_COUNT"
        );
        const busy = startHeal(pack, c, { id: "job", unitId: "unit-a", count: 1 }, t0);
        expect(
            code(() => startHeal(pack, busy, { id: "job", unitId: "unit-a", count: 1 }, t0))
        ).toBe("HEAL_BUSY");
    });

    it("uses the pack's percents", () => {
        const free = parseContentPack({
            resources: load("resources.json"),
            buildings: load("buildings.json"),
            units: load("units.json"),
            base: { heal: { costPercent: 0, timePercent: 0 } },
        });
        const c = {
            ...foundBase(free, { id: "c1", accountId: "a1" }, t0),
            wounded: { "unit-a": 4 },
        };
        const healed = settle(
            free,
            startHeal(free, c, { id: "job", unitId: "unit-a", count: 4 }, t0),
            t0
        );
        expect(healed.units).toEqual({ "unit-a": 4 });
        expect(healed.resources).toEqual(c.resources);
    });

    it("is sped up by heal and universal speed-ups, not by other queues'", () => {
        // 4 unit-a heal in 60 s.
        const c = {
            ...hurt({ "unit-a": 4 }),
            items: { "speedup-1m": 1, "speedup-heal-1m": 1, "speedup-build-1h": 1 },
        };
        const healing = startHeal(pack, c, { id: "job", unitId: "unit-a", count: 4 }, t0);
        expect(healing.healQueue[0].endsAt).toEqual(at(60));
        const target = { queue: "heal" as const, jobId: "job" };
        expect(code(() => useItem(pack, healing, "speedup-build-1h", t0, { target }))).toBe(
            "INVALID_TARGET"
        );
        const half = useItem(pack, healing, "speedup-heal-1m", at(30), { target }).base;
        expect(half.units).toEqual({ "unit-a": 4 });
        const any = useItem(pack, healing, "speedup-1m", t0, { target }).base;
        expect(any.units).toEqual({ "unit-a": 4 });
        expect(any.healQueue).toEqual([]);
    });
});
