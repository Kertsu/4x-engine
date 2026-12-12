import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it } from "vitest";

import {
    attackOf,
    chooseRole,
    DomainError,
    foundColony,
    parseContentPack,
    recallMarch,
    setFormation,
    settleWith,
    startAttack,
    type Army,
    type Colony,
    type MarchResult,
    type Membership,
    type SettleSources,
    useItem,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const pack = parseContentPack({
    resources: [...load("resources.json"), { id: "gems", premium: true }],
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
    roles: load("roles.json"),
    map: load("map.json"),
});

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);

/** Colonies by id, and the results defenders have saved, as the repositories hold them. */
let world: Map<string, Colony>;
let stored: Map<string, MarchResult>;
/** Every alliance stint, as the membership table holds it. */
let history: Membership[] = [];
const src: SettleSources = {
    colony: async (id) => world.get(id) ?? null,
    spawnArrivals: async () => [],
    rallies: async () => [],
    attackResult: async (id) => stored.get(id) ?? null,
    memberships: async (ids) => history.filter((m) => ids.includes(m.colonyId)),
    eventSchedules: async () => [],
};

// 2 × 2 colonies 6 tiles apart, centre to centre: 60 s each way.
function colony(id: string, y: number, units: Army = {}): Colony {
    const c = { ...foundColony(pack, { id, accountId: id }, t0), position: { x: 0, y }, units };
    world.set(id, c);
    return c;
}
const get = (id: string) => world.get(id)!;
const read = (id: string, s: number) => settleWith(pack, src, get(id), at(s));

/** Saves a settled colony: landed results are stored and drop out of `incoming`, as in Postgres. */
function save(c: Colony) {
    for (const a of c.incoming.filter((x) => x.result)) {
        stored.set(a.marchId, a.result!);
    }
    world.set(c.id, { ...c, incoming: c.incoming.filter((x) => !x.result) });
}

async function attack(from: string, to: string, army: Army, s: number, id = `${from}>${to}`) {
    const sent = startAttack(pack, await read(from, s), { id, target: get(to) }, army, at(s));
    save(sent);
    const d = get(to);
    world.set(to, { ...d, incoming: [...d.incoming, attackOf(pack, sent, sent.marches.at(-1)!)] });
    return sent.marches.at(-1)!;
}

const fought = (r: MarchResult | null | undefined) => {
    if (r?.outcome !== "fought") {
        throw new Error(`expected a fight, got ${JSON.stringify(r)}`);
    }
    return r;
};
const sum = (a: Record<string, number>) => Object.values(a).reduce((x, y) => x + y, 0);

beforeEach(() => {
    world = new Map();
    stored = new Map();
    history = [];
});

/** a and c attack b's two-unit garrison, both landing at 60. */
async function twoOnOne() {
    world = new Map();
    stored = new Map();
    colony("a", 0, { "unit-a": 4 });
    const b = colony("b", 6, { "unit-a": 2 });
    world.set("b", setFormation(pack, b, 0, { army: { "unit-a": 2 }, defends: true }, t0));
    colony("c", 12, { "unit-a": 4 });
    await attack("a", "b", { "unit-a": 4 }, 0);
    await attack("c", "b", { "unit-a": 4 }, 0);
}

/** Runs twoOnOne, saves b and a past the fights, optionally prunes, then reads all three. */
const runPruned = async (prune: boolean) => {
    await twoOnOne();
    // b saves both landings; a saves its march's result, c hasn't been read since.
    save(await read("b", 200));
    save(await read("a", 200));
    if (prune) {
        // The rule: the defender stored the result and the attacker's saved march has one.
        for (const id of stored.keys()) {
            const m = [...world.values()].flatMap((x) => x.marches).find((x) => x.id === id);
            if (!m || m.result) {
                stored.delete(id);
            }
        }
        expect([...stored.keys()]).toEqual(["c>b"]);
    }
    const order = prune ? ["c", "b", "a"] : ["a", "b", "c"];
    const out = new Map<string, Colony>();
    for (const id of order) {
        out.set(id, await read(id, 300));
    }
    return ["a", "b", "c"].map((id) => out.get(id));
};

describe("attacking a colony", () => {
    it("travels centre to centre and refuses the colony itself", async () => {
        colony("a", 0, { "unit-a": 2 });
        colony("b", 6);
        const m = await attack("a", "b", { "unit-a": 2 }, 0);
        expect(m).toMatchObject({ targetColonyId: "b", spawnId: null, arrivesAt: at(60) });
        expect(get("b").incoming).toHaveLength(1);
        const self = () => startAttack(pack, get("a"), { id: "x", target: get("a") }, {}, t0);
        expect(() => self()).toThrow(DomainError);
    });

    it("plunders an undefended colony up to the survivors' load and brings it home", async () => {
        colony("a", 0, { "unit-a": 2 });
        colony("b", 6);
        await attack("a", "b", { "unit-a": 2 }, 0);
        const b = await read("b", 60);
        const r = fought(b.incoming[0].result);
        expect(r).toMatchObject({ winner: "attacker", rounds: 0 });
        // Two unit-a carry 100 each; b has 506 alpha and 200 beta, the same share of each goes.
        expect(sum(r.loot!)).toBeLessThanOrEqual(200);
        expect(sum(r.loot!)).toBeGreaterThan(198);
        expect(r.loot!.alpha / 506).toBeCloseTo(r.loot!.beta / 200, 2);
        expect(b.resources.beta).toBe(200 - r.loot!.beta);
        expect(b.reports.at(-1)).toMatchObject({
            id: "a>b",
            type: "colony.attacked",
            at: at(60),
            payload: { attackerColonyId: "a", lost: r.loot },
        });

        const a = await read("a", 120);
        expect(a.marches[0].result).toEqual(r);
        expect(a.units).toEqual({ "unit-a": 2 });
        expect(a.reports.at(-1)).toMatchObject({
            type: "march.fought",
            at: at(120),
            payload: { targetColonyId: "b", reward: r.loot },
        });
    });

    it("leaves protected amounts and caps loot by what the defender has", async () => {
        colony("a", 0, { "unit-a": 20 });
        // A storehouse protects 200 alpha.
        world.set("b", {
            ...colony("b", 6),
            buildings: { ...get("b").buildings, storehouse: 1 },
            resources: { alpha: 300, beta: 50 },
        });
        await attack("a", "b", { "unit-a": 20 }, 0);
        const b = await read("b", 60);
        expect(fought(b.incoming[0].result).loot).toEqual({ alpha: 106, beta: 50 });
        expect(b.resources.alpha).toBeCloseTo(200);
    });

    it("leaves premium balances untouched without reducing the regular loot share", async () => {
        colony("a", 0, { "unit-a": 1 });
        world.set("b", { ...colony("b", 6), resources: { alpha: 94, beta: 100, gems: 1000 } });

        await attack("a", "b", { "unit-a": 1 }, 0);
        const defender = await read("b", 60);
        const attacker = await read("a", 120);

        expect(fought(defender.incoming[0].result).loot).toEqual({ alpha: 50, beta: 50 });
        expect(defender.resources).toEqual({ alpha: 50, beta: 50, gems: 1000 });
        expect(attacker.reports.at(-1)?.payload.reward).toEqual({ alpha: 50, beta: 50 });
    });

    it("carries more with the role's load effect", async () => {
        world.set("a", chooseRole(pack, colony("a", 0, { "unit-a": 1 }), "role-a", t0));
        world.set("b", { ...colony("b", 6), resources: { alpha: 1000, beta: 0 } });
        await attack("a", "b", { "unit-a": 1 }, 0);
        // 100 load × 2.5.
        expect(fought((await read("b", 60)).incoming[0].result).loot).toEqual({ alpha: 250 });
    });

    it("fights the ticked garrison at home; losses stick and a loss takes nothing", async () => {
        colony("a", 0, { "unit-a": 1 });
        const b = colony("b", 6, { "unit-a": 5 });
        world.set("b", setFormation(pack, b, 0, { army: { "unit-a": 5 }, defends: true }, t0));
        await attack("a", "b", { "unit-a": 1 }, 0);
        const settled = await read("b", 60);
        const r = fought(settled.incoming[0].result);
        expect(r.winner).toBe("defender");
        expect(r.loot).toEqual({});
        expect(settled.units["unit-a"]).toBe(5 - (r.defenderLosses["unit-a"] ?? 0));
        const a = await read("a", 120);
        expect(a.units["unit-a"] ?? 0).toBe(0);
        expect(a.reports.at(-1)?.payload.reward).toEqual({});
    });

    it("lets only units at home defend while the defender's own march is out", async () => {
        colony("a", 0, { "unit-a": 3 });
        const b = colony("b", 6, { "unit-a": 5 });
        world.set("b", setFormation(pack, b, 0, { army: { "unit-a": 5 }, defends: true }, t0));
        colony("c", 18);
        // b sends all five away before a's attack lands at 60.
        await attack("b", "c", { "unit-a": 5 }, 10);
        await attack("a", "b", { "unit-a": 3 }, 0);
        expect(fought((await read("b", 60)).incoming[0].result)).toMatchObject({
            winner: "attacker",
            defenderLosses: {},
        });
    });

    it("uses the defender's modifiers at the moment the attack lands", async () => {
        const units = { "unit-a": 3 };
        const run = async (pickAt: number | null) => {
            world = new Map();
            colony("a", 0, units);
            const b = colony("b", 6, units);
            world.set("b", setFormation(pack, b, 0, { army: units, defends: true }, t0));
            await attack("a", "b", units, 0);
            if (pickAt !== null) {
                // role-b doubles hp when defending; picked after the attack was sent.
                world.set("b", chooseRole(pack, await read("b", pickAt), "role-b", at(pickAt)));
            }
            return fought((await read("b", 60)).incoming[0].result);
        };
        expect((await run(null)).winner).toBe("draw");
        expect(await run(30)).toMatchObject({
            winner: "defender",
            defenderLosses: { "unit-a": 1 },
        });
    });

    it("gives the same results whichever colony is read first", async () => {
        await twoOnOne();
        const attackersFirst = [await read("a", 200), await read("c", 200), await read("b", 200)];
        await twoOnOne();
        // The defender reads and saves first; the attackers then get its stored results.
        save(await read("b", 200));
        const b = get("b");
        const defenderFirst = [await read("a", 200), await read("c", 200), b];
        expect(defenderFirst[0].marches).toEqual(attackersFirst[0].marches);
        expect(defenderFirst[1].marches).toEqual(attackersFirst[1].marches);
        expect(defenderFirst[0].resources).toEqual(attackersFirst[0].resources);
        expect(defenderFirst[2].units).toEqual(attackersFirst[2].units);
        expect(defenderFirst[2].resources).toEqual(attackersFirst[2].resources);
        expect(defenderFirst[2].reports).toEqual(attackersFirst[2].reports);
        // a lands first (same time, ties by march id) and meets the garrison; c finds it gone.
        expect(fought(attackersFirst[0].marches[0].result).defenderLosses["unit-a"]).toBe(2);
        expect(fought(attackersFirst[1].marches[0].result).defenderLosses).toEqual({});
    });

    it("resolves two colonies attacking each other at once", async () => {
        const a = colony("a", 0, { "unit-a": 4 });
        world.set("a", setFormation(pack, a, 0, { army: { "unit-a": 9 }, defends: true }, t0));
        const b = colony("b", 6, { "unit-a": 4 });
        world.set("b", setFormation(pack, b, 0, { army: { "unit-a": 9 }, defends: true }, t0));
        await attack("a", "b", { "unit-a": 3 }, 0);
        await attack("b", "a", { "unit-a": 3 }, 0);
        const [ra, rb] = [await read("a", 120), await read("b", 120)];
        // Each lands at 60 while the other's 3 are away, so 1 defender meets 3 attackers.
        expect(fought(ra.marches[0].result)).toMatchObject({ winner: "attacker" });
        expect(fought(rb.marches[0].result)).toMatchObject({ winner: "attacker" });
        expect(ra.units["unit-a"]).toBe(
            3 - (fought(ra.marches[0].result).attackerLosses["unit-a"] ?? 0)
        );
    });

    it("gives the same results after pruning attacks both sides have saved past", async () => {
        const full = await runPruned(false);
        expect(await runPruned(true)).toEqual(full);
    });

    it("never lands a recalled attack", async () => {
        colony("a", 0, { "unit-a": 2 });
        colony("b", 6);
        await attack("a", "b", { "unit-a": 2 }, 0);
        save(recallMarch(pack, await read("a", 30), "a>b", at(30), "walk"));
        // The application deletes the attack row with the recall.
        world.set("b", { ...get("b"), incoming: [] });
        expect((await read("a", 60)).units).toEqual({ "unit-a": 2 });
        expect((await read("b", 60)).reports).toEqual([]);
    });
});

/** Uses a one-hour shield perk on colony `id` at `s`. */
const shield = async (id: string, s: number) =>
    world.set(
        id,
        useItem(pack, { ...(await read(id, s)), items: { "shield-1h": 1 } }, "shield-1h", at(s))
    );

const stint = (colonyId: string, from: number, to: number | null = null): Membership => ({
    colonyId,
    allianceId: "x",
    joinedAt: at(from),
    leftAt: to === null ? null : at(to),
});

describe("alliances", () => {
    it("refuses an attack on an ally", () => {
        colony("a", 0, { "unit-a": 2 });
        colony("b", 6);
        expect(() =>
            startAttack(pack, get("a"), { id: "x", target: get("b"), allied: true }, {}, t0)
        ).toThrow(expect.objectContaining({ code: "ALLIED_TARGET" }));
    });

    it("lets an attack find no-target if the two are allied when it lands", async () => {
        // a attacks b at 0 (lands at 60), then joins b's alliance at 30.
        colony("a", 0, { "unit-a": 2 });
        colony("b", 6, { "unit-a": 1 });
        world.set(
            "b",
            setFormation(pack, get("b"), 0, { army: { "unit-a": 1 }, defends: true }, t0)
        );
        await attack("a", "b", { "unit-a": 2 }, 0);
        history = [stint("b", 0), stint("a", 30)];
        // Whichever colony is read first, both see no fight.
        const aFirst = await read("a", 120);
        const bFirst = await read("b", 120);
        expect(aFirst.marches[0].result).toEqual({ outcome: "no-target" });
        expect(aFirst.units).toEqual({ "unit-a": 2 });
        expect(bFirst.incoming[0].result).toEqual({ outcome: "no-target" });
        expect(bFirst.units).toEqual({ "unit-a": 1 });
        expect(bFirst.reports.at(-1)).toMatchObject({
            type: "colony.attacked",
            payload: { result: { outcome: "no-target" }, lost: {} },
        });
    });

    it("lands as usual if they ally only at or after the landing", async () => {
        colony("a", 0, { "unit-a": 2 });
        colony("b", 6);
        await attack("a", "b", { "unit-a": 2 }, 0);
        // a joins at 60, the very moment the attack lands: that moment is already past.
        history = [stint("b", 0), stint("a", 60)];
        expect((await read("b", 60)).incoming[0].result?.outcome).toBe("fought");
        expect((await read("a", 120)).marches[0].result?.outcome).toBe("fought");
    });

    it("lands as usual if they split up before it lands", async () => {
        colony("a", 0, { "unit-a": 2 });
        colony("b", 6);
        history = [stint("b", 0), stint("a", 0, 30)];
        await attack("a", "b", { "unit-a": 2 }, 40);
        expect((await read("a", 200)).marches[0].result?.outcome).toBe("fought");
    });
});

describe("shields", () => {
    it("refuses an attack on a shielded colony", async () => {
        colony("a", 0, { "unit-a": 2 });
        colony("b", 6);
        await shield("b", 0);
        await expect(attack("a", "b", { "unit-a": 2 }, 10)).rejects.toMatchObject({
            code: "TARGET_SHIELDED",
        });
        // Once it ends (after 3600 s), b can be attacked again.
        await attack("a", "b", { "unit-a": 2 }, 3600);
    });

    it("turns an attack already on its way into no-target if it lands under a shield", async () => {
        colony("a", 0, { "unit-a": 2 });
        colony("b", 6);
        await attack("a", "b", { "unit-a": 2 }, 0);
        await shield("b", 30);
        const b = await read("b", 60);
        expect(b.incoming[0].result).toEqual({ outcome: "no-target" });
        expect(b.reports.at(-1)).toMatchObject({
            type: "colony.attacked",
            payload: { result: { outcome: "no-target" }, lost: {} },
        });
        const a = await read("a", 120);
        expect(a.units).toEqual({ "unit-a": 2 });
        expect(a.reports.at(-1)).toMatchObject({
            type: "march.no-target",
            payload: { reward: {} },
        });
    });

    it("ends the attacker's own shield", async () => {
        colony("a", 0, { "unit-a": 2 });
        colony("b", 6);
        await shield("a", 0);
        expect(get("a").perks).toHaveLength(1);
        await attack("a", "b", { "unit-a": 2 }, 10);
        expect(get("a").perks).toEqual([]);
    });
});
