import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it } from "vitest";

import {
    attackOf,
    chooseRole,
    DomainError,
    foundBase,
    joinRally,
    parseContentPack,
    recallMarch,
    recallRally,
    setFormation,
    settleWith,
    startAttack,
    startBaseRally,
    startUpgrade,
    type Army,
    type AttackResult,
    type Base,
    type Membership,
    type Rally,
    type SettleSources,
    useItem,
} from "../src/index.js";
import { landAttacks } from "./attack-landings.js";
import { launched } from "./launched-rally.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const pack = parseContentPack({
    resources: [...load("resources.json"), { id: "gems", premium: true }],
    buildings: [
        ...load("buildings.json"),
        {
            id: "fortification",
            levels: [
                { buildSeconds: 60, modifiers: [{ stat: "hp", percent: 100, when: "defending" }] },
            ],
        },
        {
            id: "ward",
            levels: [{ buildSeconds: 60, effects: [{ type: "hospitalCapacity", percent: -100 }] }],
        },
        {
            id: "garrison-hall",
            levels: [
                {
                    buildSeconds: 60,
                    modifiers: [{ stat: "hp", percent: 300, when: "garrisoning" }],
                },
            ],
        },
    ],
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
    roles: load("roles.json"),
    map: load("map.json"),
    base: { rallyWaitSeconds: [60] },
});

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);

/** Bases by id, and the results defenders have saved, as the repositories hold them. */
let world: Map<string, Base>;
let stored: Map<string, AttackResult>;
let rallies: Map<string, Rally>;
/** Every alliance stint, as the membership table holds it. */
let history: Array<Membership> = [];
const src: SettleSources = {
    base: async (id) => world.get(id) ?? null,
    spawnArrivals: async () => [],
    rallies: async (ids) =>
        ids.flatMap((id) => {
            const rally = rallies.get(id);
            return rally ? [launched(rally, history)] : [];
        }),
    attackResult: async (id) => stored.get(id) ?? null,
    memberships: async (ids) => history.filter((m) => ids.includes(m.baseId)),
    eventSchedules: async () => [],
};

// 2 × 2 bases 6 tiles apart, centre to centre: 60 s each way.
function base(id: string, y: number, units: Army = {}): Base {
    const c = {
        ...foundBase(pack, { id, accountId: id, homeWorldId: "world" }, t0),
        position: { x: 0, y },
        units,
    };
    world.set(id, c);
    return c;
}
const get = (id: string) => world.get(id)!;
/** Reads a base at `s`, once the list has landed the attacks due by then. */
async function read(id: string, s: number) {
    await landAttacks({ pack, sources: src, ids: () => world.keys(), load: get, save }, at(s));
    return settleWith(pack, src, get(id), at(s));
}
const isResult = (value: unknown): value is AttackResult =>
    typeof value === "object" && value !== null && "outcome" in value;

/** How the last attack on the base ended, as its report has it. */
function landing(c: Base): AttackResult {
    const report = c.reports.findLast(({ type }) => type === "base.attacked");
    const result = report?.payload.result;
    if (!isResult(result)) {
        throw new Error(`nothing landed on ${c.id}`);
    }
    return result;
}

/** Saves a settled base: landed results are stored and drop out of `incoming`, as in Postgres. */
function save(c: Base) {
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

function isFought<Result extends AttackResult>(
    result: Result | null | undefined
): result is Extract<Result, { outcome: "fought" }> {
    return result?.outcome === "fought";
}

function fought<Result extends AttackResult>(result: Result | null | undefined) {
    if (!isFought(result)) {
        throw new Error(`expected a fight, got ${JSON.stringify(result)}`);
    }
    return result;
}
const sum = (a: Record<string, number>) => Object.values(a).reduce((x, y) => x + y, 0);

beforeEach(() => {
    world = new Map();
    stored = new Map();
    rallies = new Map();
    history = [];
});

function rallyOnBase(leaderCount = 1, joinerCount = 1, defenders = 0) {
    const leader = base("leader", 0, { "unit-a": leaderCount });
    const farther = chooseRole(pack, base("joiner", -2, { "unit-a": joinerCount }), "role-a", t0);
    const target = {
        ...base("target", 6, { "unit-a": defenders }),
        resources: { alpha: 0, beta: 101, gems: 1000 },
    };
    const defending =
        defenders > 0
            ? setFormation(pack, target, 0, { army: target.units, defends: true }, t0)
            : target;
    history = [leader, farther].map(({ id }) => ({
        baseId: id,
        allianceId: "alliance",
        joinedAt: at(-1),
        leftAt: null,
    }));
    const started = startBaseRally(
        pack,
        leader,
        { id: "rally", launchId: "launch", target, waitSeconds: 60 },
        leader.units,
        "alliance",
        at(0)
    );
    const joined = joinRally(
        pack,
        farther,
        started.rally,
        "join",
        farther.units,
        "alliance",
        at(5)
    );
    const rally = { ...started.rally, joins: [joined.join] };
    rallies.set(rally.id, rally);
    save(started.base);
    save({ ...joined.base, role: null });
    save({ ...defending, incoming: [started.attack] });
    return rally;
}

describe("base rally settlement", () => {
    it("applies a building's garrisoning bonus when the host defends a rally", async () => {
        rallyOnBase(1, 1, 2);
        save(
            startUpgrade(
                pack,
                await read("target", 60),
                { id: "job", buildingId: "garrison-hall" },
                at(60)
            )
        );

        expect(fought(landing(await read("target", 120)))).toMatchObject({
            winner: "defender",
            defenderLosses: { "unit-a": 0 },
        });
    });

    it("lands once, rounds shares down for joiners, and uses each own return and snapshot", async () => {
        rallyOnBase();

        const joinerFirst = await read("joiner", 200);
        const defender = await read("target", 120);
        expect(defender.resources).toEqual({ alpha: 0, beta: 0, gems: 1000 });
        expect(defender.reports).toMatchObject([
            {
                type: "base.attacked",
                at: at(120),
                payload: {
                    participantBaseIds: ["leader", "joiner"],
                    lost: { alpha: 12, beta: 101 },
                },
            },
        ]);
        save(defender);

        expect((await read("joiner", 199)).reports).toEqual([]);
        expect((await read("joiner", 200)).reports).toEqual(joinerFirst.reports);
        expect(joinerFirst.reports).toMatchObject([
            { type: "march.fought", at: at(200), payload: { reward: { alpha: 8, beta: 72 } } },
        ]);
        expect((await read("leader", 180)).reports).toMatchObject([
            { type: "march.fought", at: at(180), payload: { reward: { alpha: 4, beta: 29 } } },
        ]);
        expect((await read("target", 200)).reports).toEqual(defender.reports);
    });

    it("returns distinct losses and admits wounds only at the base that owns them", async () => {
        rallyOnBase(4, 2, 5);
        const leader = get("leader");
        save({ ...leader, buildings: { ...leader.buildings, hospital: [1] } });
        const defender = get("target");
        save({ ...defender, buildings: { ...defender.buildings, hospital: [1] } });

        expect((await read("leader", 179)).wounded).toEqual({});
        const leaderHome = await read("leader", 180);
        expect(leaderHome.wounded).toEqual({ "unit-a": 1 });
        expect(leaderHome.marches[0].result).toMatchObject({
            attackerLosses: { "unit-a": 2 },
            defenderLosses: { "unit-a": 5 },
        });
        const joinerHome = await read("joiner", 200);
        expect(joinerHome.wounded).toEqual({});
        expect(joinerHome.marches[0].result).toMatchObject({ attackerLosses: { "unit-a": 1 } });
        expect((await read("target", 120)).wounded).toEqual({ "unit-a": 2 });
    });

    it("sizes each owner's hospital when its troops get home, with levels finished meanwhile", async () => {
        rallyOnBase(4, 2, 5);
        const leader = get("leader");
        save({ ...leader, buildings: { ...leader.buildings, hospital: [1] } });
        // The ward finishes at 120, while the rally is out, and leaves no room by the return.
        save(
            startUpgrade(pack, await read("leader", 60), { id: "job", buildingId: "ward" }, at(60))
        );

        const leaderHome = await read("leader", 180);
        expect(leaderHome.marches[0].result).toMatchObject({ attackerLosses: { "unit-a": 2 } });
        expect(leaderHome.wounded).toEqual({});
    });

    it.each(["alliance", "shield"])("rechecks the defender's %s at landing", async (protection) => {
        rallyOnBase();
        if (protection === "alliance") {
            history.push({
                baseId: "target",
                allianceId: "alliance",
                joinedAt: at(100),
                leftAt: null,
            });
        } else {
            await shield("target", 100);
        }

        expect((await read("target", 120)).reports).toMatchObject([
            { type: "base.attacked", payload: { result: { outcome: "no-target" } } },
        ]);
        for (const id of ["leader", "joiner"]) {
            expect((await read(id, 200)).marches[0].result).toEqual({ outcome: "no-target" });
        }
    });

    it("never lands or files a defender report after the leader cancels", async () => {
        const rally = rallyOnBase();
        rallies.set(rally.id, recallRally(rally, "leader", at(25)));

        expect((await read("target", 120)).reports).toEqual([]);
        expect((await read("joiner", 45)).marches[0]).toMatchObject({
            returned: true,
            result: { outcome: "recalled" },
        });
    });
});

/** a and c attack b's two-unit garrison, both landing at 60. */
async function twoOnOne() {
    world = new Map();
    stored = new Map();
    base("a", 0, { "unit-a": 4 });
    const b = base("b", 6, { "unit-a": 2 });
    world.set("b", setFormation(pack, b, 0, { army: { "unit-a": 2 }, defends: true }, t0));
    base("c", 12, { "unit-a": 4 });
    await attack("a", "b", { "unit-a": 4 }, 0);
    await attack("c", "b", { "unit-a": 4 }, 0);
}

describe("attacking a base", () => {
    it("travels centre to centre and refuses the base itself", async () => {
        base("a", 0, { "unit-a": 2 });
        base("b", 6);
        const m = await attack("a", "b", { "unit-a": 2 }, 0);
        expect(m).toMatchObject({ targetBaseId: "b", spawnId: null, arrivesAt: at(60) });
        expect(get("b").incoming).toHaveLength(1);
        const self = () => startAttack(pack, get("a"), { id: "x", target: get("a") }, {}, t0);
        expect(() => self()).toThrow(DomainError);
    });

    it("plunders an undefended base up to the survivors' load and brings it home", async () => {
        base("a", 0, { "unit-a": 2 });
        base("b", 6);
        await attack("a", "b", { "unit-a": 2 }, 0);
        const b = await read("b", 60);
        const r = fought(landing(b));
        expect(r).toMatchObject({ winner: "attacker", rounds: 0 });
        // Two unit-a carry 100 each; b has 506 alpha and 200 beta, the same share of each goes.
        expect(sum(r.loot!)).toBeLessThanOrEqual(200);
        expect(sum(r.loot!)).toBeGreaterThan(198);
        expect(r.loot!.alpha / 506).toBeCloseTo(r.loot!.beta / 200, 2);
        expect(b.resources.beta).toBe(200 - r.loot!.beta);
        expect(b.reports.at(-1)).toMatchObject({
            id: "a>b",
            type: "base.attacked",
            at: at(60),
            payload: { attackerBaseId: "a", lost: r.loot },
        });

        const a = await read("a", 120);
        expect(a.marches[0].result).toEqual(r);
        expect(a.units).toEqual({ "unit-a": 2 });
        expect(a.reports.at(-1)).toMatchObject({
            type: "march.fought",
            at: at(120),
            payload: { targetBaseId: "b", reward: r.loot },
        });
    });

    it("leaves protected amounts and caps loot by what the defender has", async () => {
        base("a", 0, { "unit-a": 20 });
        // A storehouse protects 200 alpha.
        world.set("b", {
            ...base("b", 6),
            buildings: { ...get("b").buildings, storehouse: [1] },
            resources: { alpha: 300, beta: 50 },
        });
        await attack("a", "b", { "unit-a": 20 }, 0);
        const b = await read("b", 60);
        expect(fought(landing(b)).loot).toEqual({ alpha: 106, beta: 50 });
        expect(b.resources.alpha).toBeCloseTo(200);
    });

    it("leaves premium balances untouched without reducing the regular loot share", async () => {
        base("a", 0, { "unit-a": 1 });
        world.set("b", { ...base("b", 6), resources: { alpha: 94, beta: 100, gems: 1000 } });

        await attack("a", "b", { "unit-a": 1 }, 0);
        const defender = await read("b", 60);
        const attacker = await read("a", 120);

        expect(fought(landing(defender)).loot).toEqual({ alpha: 50, beta: 50 });
        expect(defender.resources).toEqual({ alpha: 50, beta: 50, gems: 1000 });
        expect(attacker.reports.at(-1)?.payload.reward).toEqual({ alpha: 50, beta: 50 });
    });

    it("carries more with the role's load effect", async () => {
        world.set("a", chooseRole(pack, base("a", 0, { "unit-a": 1 }), "role-a", t0));
        world.set("b", { ...base("b", 6), resources: { alpha: 1000, beta: 0 } });
        await attack("a", "b", { "unit-a": 1 }, 0);
        // 100 load × 2.5.
        expect(fought(landing(await read("b", 60))).loot).toEqual({ alpha: 250 });
    });

    it("fights the ticked garrison at home; losses stick and a loss takes nothing", async () => {
        base("a", 0, { "unit-a": 1 });
        const b = base("b", 6, { "unit-a": 5 });
        world.set("b", setFormation(pack, b, 0, { army: { "unit-a": 5 }, defends: true }, t0));
        await attack("a", "b", { "unit-a": 1 }, 0);
        const settled = await read("b", 60);
        const r = fought(landing(settled));
        expect(r.winner).toBe("defender");
        expect(r.loot).toEqual({});
        expect(settled.units["unit-a"]).toBe(5 - (r.defenderLosses["unit-a"] ?? 0));
        const a = await read("a", 120);
        expect(a.units["unit-a"] ?? 0).toBe(0);
        expect(a.reports.at(-1)?.payload.reward).toEqual({});
    });

    it("lets only units at home defend while the defender's own march is out", async () => {
        base("a", 0, { "unit-a": 3 });
        const b = base("b", 6, { "unit-a": 5 });
        world.set("b", setFormation(pack, b, 0, { army: { "unit-a": 5 }, defends: true }, t0));
        base("c", 18);
        // b sends all five away before a's attack lands at 60.
        await attack("b", "c", { "unit-a": 5 }, 10);
        await attack("a", "b", { "unit-a": 3 }, 0);
        expect(fought(landing(await read("b", 60)))).toMatchObject({
            winner: "attacker",
            defenderLosses: {},
        });
    });

    it("uses the defender's modifiers at the moment the attack lands", async () => {
        const units = { "unit-a": 3 };
        const run = async (pickAt: number | null) => {
            world = new Map();
            base("a", 0, units);
            const b = base("b", 6, units);
            world.set("b", setFormation(pack, b, 0, { army: units, defends: true }, t0));
            await attack("a", "b", units, 0);
            if (pickAt !== null) {
                // role-b doubles hp when defending; picked after the attack was sent.
                world.set("b", chooseRole(pack, await read("b", pickAt), "role-b", at(pickAt)));
            }
            return fought(landing(await read("b", 60)));
        };
        expect((await run(null)).winner).toBe("draw");
        expect(await run(30)).toMatchObject({
            winner: "defender",
            defenderLosses: { "unit-a": 1 },
        });
    });

    it.each([
        { buildingId: "fortification", startAt: 0, winner: "defender" },
        { buildingId: "fortification", startAt: 1, winner: "draw" },
        { buildingId: "garrison-hall", startAt: 0, winner: "defender" },
        { buildingId: "garrison-hall", startAt: 1, winner: "draw" },
    ])(
        "counts $buildingId on defense only if finished by landing (start: $startAt)",
        async ({ buildingId, startAt, winner }) => {
            const army = { "unit-a": 3 };
            base("attacker", 0, army);
            const defender = base("defender", 6, army);
            save(setFormation(pack, defender, 0, { army, defends: true }, t0));

            await attack("attacker", "defender", army, 0);
            save(
                startUpgrade(
                    pack,
                    await read("defender", startAt),
                    { id: "job", buildingId },
                    at(startAt)
                )
            );

            expect(fought(landing(await read("defender", 60))).winner).toBe(winner);
        }
    );

    it("gives the same results whichever base is read first", async () => {
        await twoOnOne();
        const attackersFirst = [await read("a", 200), await read("c", 200), await read("b", 200)];
        await twoOnOne();
        // The defender reads and saves first.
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

    it("resolves two bases attacking each other at once", async () => {
        const a = base("a", 0, { "unit-a": 4 });
        world.set("a", setFormation(pack, a, 0, { army: { "unit-a": 9 }, defends: true }, t0));
        const b = base("b", 6, { "unit-a": 4 });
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

    it("keeps nothing of an attack once it landed, and changes nobody's result later", async () => {
        await twoOnOne();
        // Reading any base lands both, and saves every side of each.
        await read("c", 60);
        expect([...world.values()].flatMap((c) => c.incoming)).toEqual([]);
        expect(stored.size).toBe(0);
        const results = ["a", "c"].map((id) => get(id).marches[0].result);
        expect(results.map((result) => fought(result).winner)).toEqual(["attacker", "attacker"]);

        // Without the target nothing could be worked out again.
        world.delete("b");
        const later = [await read("a", 300), await read("c", 300)];
        expect(later.map((c) => c.marches[0].result)).toEqual(results);
        expect(later.map((c) => c.marches[0].returned)).toEqual([true, true]);
    });

    it("never lands a recalled attack", async () => {
        base("a", 0, { "unit-a": 2 });
        base("b", 6);
        await attack("a", "b", { "unit-a": 2 }, 0);
        save(recallMarch(pack, await read("a", 30), "a>b", at(30), "walk"));
        // The application deletes the attack row with the recall.
        world.set("b", { ...get("b"), incoming: [] });
        expect((await read("a", 60)).units).toEqual({ "unit-a": 2 });
        expect((await read("b", 60)).reports).toEqual([]);
    });
});

/** Uses a one-hour shield perk on base `id` at `s`. */
const shield = async (id: string, s: number) =>
    world.set(
        id,
        useItem(pack, { ...(await read(id, s)), items: { "shield-1h": 1 } }, "shield-1h", at(s))
            .base
    );

const stint = (baseId: string, from: number, to: number | null = null): Membership => ({
    baseId,
    allianceId: "x",
    joinedAt: at(from),
    leftAt: to === null ? null : at(to),
});

describe("alliances", () => {
    it("refuses an attack on an ally", () => {
        base("a", 0, { "unit-a": 2 });
        base("b", 6);
        expect(() =>
            startAttack(pack, get("a"), { id: "x", target: get("b"), allied: true }, {}, t0)
        ).toThrow(expect.objectContaining({ code: "ALLIED_TARGET" }));
    });

    it("lets an attack find no-target if the two are allied when it lands", async () => {
        // a attacks b at 0 (lands at 60), then joins b's alliance at 30.
        base("a", 0, { "unit-a": 2 });
        base("b", 6, { "unit-a": 1 });
        world.set(
            "b",
            setFormation(pack, get("b"), 0, { army: { "unit-a": 1 }, defends: true }, t0)
        );
        await attack("a", "b", { "unit-a": 2 }, 0);
        history = [stint("b", 0), stint("a", 30)];
        // Whichever base is read first, both see no fight.
        const aFirst = await read("a", 120);
        const bFirst = await read("b", 120);
        expect(aFirst.marches[0].result).toEqual({ outcome: "no-target" });
        expect(aFirst.units).toEqual({ "unit-a": 2 });
        expect(landing(bFirst)).toEqual({ outcome: "no-target" });
        expect(bFirst.units).toEqual({ "unit-a": 1 });
        expect(bFirst.reports.at(-1)).toMatchObject({
            type: "base.attacked",
            payload: { result: { outcome: "no-target" }, lost: {} },
        });
    });

    it("lands as usual if they ally only at or after the landing", async () => {
        base("a", 0, { "unit-a": 2 });
        base("b", 6);
        await attack("a", "b", { "unit-a": 2 }, 0);
        // a joins at 60, the very moment the attack lands: that moment is already past.
        history = [stint("b", 0), stint("a", 60)];
        expect(landing(await read("b", 60)).outcome).toBe("fought");
        expect((await read("a", 120)).marches[0].result?.outcome).toBe("fought");
    });

    it("lands as usual if they split up before it lands", async () => {
        base("a", 0, { "unit-a": 2 });
        base("b", 6);
        history = [stint("b", 0), stint("a", 0, 30)];
        await attack("a", "b", { "unit-a": 2 }, 40);
        expect((await read("a", 200)).marches[0].result?.outcome).toBe("fought");
    });
});

describe("shields", () => {
    it("refuses an attack on a shielded base", async () => {
        base("a", 0, { "unit-a": 2 });
        base("b", 6);
        await shield("b", 0);
        await expect(attack("a", "b", { "unit-a": 2 }, 10)).rejects.toMatchObject({
            code: "TARGET_SHIELDED",
        });
        // Once it ends (after 3600 s), b can be attacked again.
        await attack("a", "b", { "unit-a": 2 }, 3600);
    });

    it("turns an attack already on its way into no-target if it lands under a shield", async () => {
        base("a", 0, { "unit-a": 2 });
        base("b", 6);
        await attack("a", "b", { "unit-a": 2 }, 0);
        await shield("b", 30);
        const b = await read("b", 60);
        expect(landing(b)).toEqual({ outcome: "no-target" });
        expect(b.reports.at(-1)).toMatchObject({
            type: "base.attacked",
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
        base("a", 0, { "unit-a": 2 });
        base("b", 6);
        await shield("a", 0);
        expect(get("a").perks).toHaveLength(1);
        await attack("a", "b", { "unit-a": 2 }, 10);
        expect(get("a").perks).toEqual([]);
        // The first attack is the forfeit of beginner protection, and later ones don't move it.
        expect(get("a").beginnerProtectionForfeitedAt).toEqual(at(10));
        await attack("a", "b", { "unit-a": 1 }, 200, "again");
        expect(get("a").beginnerProtectionForfeitedAt).toEqual(at(10));
    });
});
