import { readFileSync } from "node:fs";

import { beforeEach, expect, it } from "vitest";

import {
    attackOf,
    foundBase,
    landReinforcement,
    parseContentPack,
    recallReinforcement,
    reinforcementSurvivors,
    settleWith,
    startAttack,
    startBaseRally,
    startReinforcement,
    type Army,
    type AttackResult,
    type Base,
    type Membership,
    type Rally,
    type Reinforcement,
    type SettleSources,
} from "../src/index.js";
import { landAttacks } from "./attack-landings.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string) => JSON.parse(readFileSync(new URL(file, dir), "utf8"));
const pack = parseContentPack({
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
    research: [
        {
            id: "triage",
            levels: [
                { researchSeconds: 60, effects: [{ type: "hospitalCapacity", percent: -95 }] },
            ],
        },
    ],
    map: load("map.json"),
    base: { grants: { marches: 2 }, rallyWaitSeconds: [60] },
});

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);

/** Bases without their deployments, and the shared deployment rows, as Postgres holds them. */
let world: Map<string, Base>;
let rows: Map<string, Reinforcement>;
let stored: Map<string, AttackResult>;
let rallies: Map<string, Rally>;
/** The leaders of `rallies`, each in an alliance of its own. */
let stints: Array<Membership>;
const sources: SettleSources = {
    base: async (id) => get(id),
    spawnArrivals: async () => [],
    transfersLandingAt: async () => [],
    scouts: { arrivals: async () => [], result: async () => null },
    rallies: async (ids) => ids.flatMap((id) => rallies.get(id) ?? []),
    nodeArrivals: async () => [],
    attackResult: async (id) => stored.get(id) ?? null,
    hostFights: async (ids) =>
        new Map(
            ids.map((id) => {
                const { defences, hostBaseId } = rows.get(id)!;
                const incoming = world.get(hostBaseId)!.incoming.filter(({ result }) => !result);
                return [id, { defences, unsavedAt: incoming.map(({ arrivesAt }) => arrivesAt) }];
            })
        ),
    memberships: async (baseIds) => stints.filter(({ baseId }) => baseIds.includes(baseId)),
    eventSchedules: async () => [],
    alliancePoints: async () => [],
    savedWindows: async () => [],
};

// 2 × 2 bases 6 tiles apart, centre to centre: 60 s each way.
function base(id: string, y: number, units: Army = {}): Base {
    const founded = {
        ...foundBase(pack, { id, accountId: id, homeWorldId: "world" }, t0),
        position: { x: 0, y },
    };
    const created = {
        ...founded,
        units,
        buildings: { ...founded.buildings, hospital: [1] },
        formations: [{ army: units, defends: true }],
    };
    world.set(id, created);
    return created;
}

/** A base as loaded: its own rows until saved home, hosted rows until saved past their end. */
function get(id: string): Base | null {
    const found = world.get(id);
    if (!found) {
        return null;
    }
    const reinforcements = [...rows.values()].filter(
        (row) =>
            (row.senderBaseId === id && !row.returned) ||
            (row.hostBaseId === id && (!row.recall || row.recall.at > found.resourcesAt))
    );
    return { ...found, reinforcements };
}

/** Reads the base at `seconds`, once the list has processed what arrived by then. */
async function read(id: string, seconds: number) {
    for (const row of rows.values()) {
        if (row.arrivesAt <= at(seconds)) {
            rows.set(
                row.id,
                landReinforcement(row, () => true)
            );
        }
    }
    await landAttacks(
        { pack, sources, ids: () => world.keys(), load: (baseId) => get(baseId)!, save },
        at(seconds)
    );
    return settleWith(pack, sources, get(id)!, at(seconds));
}

/** How the only attack on the base ended, as its report has it. */
function attacked(host: Base) {
    expect(host.reports.map(({ type }) => type)).toEqual(["base.attacked"]);
    return host.reports[0].payload.result;
}

/** Saves like Postgres: hosts write defences and wipe-outs, senders their returns. */
function save(saved: Base) {
    for (const landed of saved.incoming.filter((incoming) => incoming.result)) {
        stored.set(landed.marchId, landed.result!);
    }
    for (const row of saved.reinforcements) {
        const current = rows.get(row.id) ?? row;
        if (row.hostBaseId === saved.id) {
            const closes = row.recall && (!current.recall || row.recall.at < current.recall.at);
            rows.set(row.id, {
                ...current,
                defences: row.defences,
                recall: closes ? row.recall : current.recall,
            });
        } else {
            rows.set(row.id, { ...current, returned: row.returned });
        }
    }
    world.set(saved.id, {
        ...saved,
        reinforcements: [],
        incoming: saved.incoming.filter((incoming) => !incoming.result),
    });
}

async function reinforce(from: string, to: string, army: Army, seconds: number) {
    const sent = startReinforcement(
        pack,
        await read(from, seconds),
        { id: `${from}>${to}`, host: await read(to, seconds), allied: true },
        army,
        at(seconds)
    );
    rows.set(sent.reinforcement.id, sent.reinforcement);
    save(sent.base);
}

async function attack(from: string, to: string, army: Army, seconds: number) {
    const sent = startAttack(
        pack,
        await read(from, seconds),
        { id: `${from}>${to}`, target: get(to)! },
        army,
        at(seconds)
    );
    save(sent);
    const defender = world.get(to)!;
    world.set(to, {
        ...defender,
        incoming: [...defender.incoming, attackOf(pack, sent, sent.marches.at(-1)!)],
    });
}

/** The deployment's only defence so far. */
function fought(row: Reinforcement) {
    expect(row.defences).toHaveLength(1);
    return row.defences[0];
}

beforeEach(() => {
    world = new Map();
    rows = new Map();
    stored = new Map();
    rallies = new Map();
    stints = [];
});

it("defends with stationed allies, reports their losses, and brings back survivors and wounded", async () => {
    base("host", 0, { "unit-a": 5 });
    base("ally", 6, { "unit-a": 20 });
    base("raider", -6, { "unit-a": 8 });
    await reinforce("ally", "host", { "unit-a": 20 }, 0);
    await attack("raider", "host", { "unit-a": 8 }, 10);

    const host = await read("host", 70);
    expect(attacked(host)).toMatchObject({ outcome: "fought", winner: "defender" });
    const [report] = host.reports;
    expect(report).toMatchObject({
        type: "base.attacked",
        payload: { allyLosses: { ally: expect.any(Object) } },
    });
    const allyLost = fought(host.reinforcements[0]).lost;
    expect(allyLost["unit-a"]).toBeGreaterThan(0);

    // The landing saved the sender's side with it, so nothing of the host is needed any more.
    const fromStore = await read("ally", 80);
    expect(world.get("ally")!.reports).toEqual(fromStore.reports);
    expect(fromStore.reports).toMatchObject([
        {
            id: "raider>host:ally>host",
            type: "garrison.fought",
            at: at(70),
            payload: {
                reinforcementId: "ally>host",
                hostBaseId: "host",
                attackerBaseId: "raider",
                winner: "defender",
                lost: allyLost,
            },
        },
    ]);
    save(fromStore);

    // Survivors keep defending; recalled at 100, they are home a leg later.
    const recalled = recallReinforcement(rows.get("ally>host")!, at(100));
    rows.set(recalled.id, recalled);
    const home = await read("ally", 160);
    const lost = allyLost["unit-a"];
    const wounded = Math.min(10, Math.floor(lost / 2));
    expect(home.units).toEqual({ "unit-a": 20 - lost });
    expect(home.wounded).toEqual(wounded > 0 ? { "unit-a": wounded } : {});
    expect(home.reports).toHaveLength(1);
});

it("ends a wiped-out deployment at the landing and walks it home empty", async () => {
    base("host", 0);
    base("ally", 6, { "unit-a": 3 });
    base("raider", -6, { "unit-a": 50 });
    await reinforce("ally", "host", { "unit-a": 3 }, 0);
    await attack("raider", "host", { "unit-a": 50 }, 10);

    const host = await read("host", 70);
    expect(attacked(host)).toMatchObject({ outcome: "fought", winner: "attacker" });
    expect(rows.get("ally>host")!.recall).toEqual({ at: at(70), returnsAt: at(130) });

    const walking = await read("ally", 129);
    expect(walking.units).toEqual({ "unit-a": 0 });
    expect(walking.reinforcements[0].recall).toEqual({ at: at(70), returnsAt: at(130) });
    expect(() => recallReinforcement(walking.reinforcements[0], at(129))).toThrow(
        expect.objectContaining({ code: "REINFORCEMENT_NOT_RECALLABLE" })
    );

    const home = await read("ally", 130);
    expect(home.units).toEqual({ "unit-a": 0 });
    expect(home.wounded).toEqual({ "unit-a": 1 });
});

it("admits a returning deployment's wounded up to the sender's scaled hospital", async () => {
    base("host", 0);
    const ally = base("ally", 6, { "unit-a": 3 });
    world.set("ally", { ...ally, research: { triage: 1 } });
    base("raider", -6, { "unit-a": 50 });
    await reinforce("ally", "host", { "unit-a": 3 }, 0);
    await attack("raider", "host", { "unit-a": 50 }, 10);
    save(await read("host", 70));

    // 10 × 5 % is 0.5, rounded down: the one unit that would be wounded dies.
    const home = await read("ally", 130);
    expect(home.units).toEqual({ "unit-a": 0 });
    expect(home.wounded).toEqual({});
});

it("leaves out deployments still travelling or recalled before the landing", async () => {
    base("host", 0, { "unit-a": 5 });
    base("ally", 6, { "unit-a": 20 });
    base("late", 12, { "unit-a": 20 });
    base("raider", -6, { "unit-a": 8 });
    await reinforce("ally", "host", { "unit-a": 20 }, 0);
    await reinforce("late", "host", { "unit-a": 20 }, 0);
    const recalled = recallReinforcement(rows.get("ally>host")!, at(70));
    rows.set(recalled.id, recalled);
    await attack("raider", "host", { "unit-a": 8 }, 10);

    const host = await read("host", 70);
    expect(host.reports[0].payload).not.toHaveProperty("allyLosses");
    expect((await read("ally", 200)).units).toEqual({ "unit-a": 20 });
    expect((await read("late", 200)).reports).toEqual([]);
});

it("counts troops only once their arrival is processed, or due at the very instant", async () => {
    base("host", 0, { "unit-a": 5 });
    base("ally", 6, { "unit-a": 20 });
    base("raider", -6, { "unit-a": 8 });
    await reinforce("ally", "host", { "unit-a": 20 }, 0);
    await attack("raider", "host", { "unit-a": 8 }, 0);
    // A settle on its own, without the list: nothing has processed the arrival.
    const settledAt = (seconds: number) =>
        settleWith(pack, sources, get("host")!, at(seconds), { landing: ["raider>host"] });

    const together = await settledAt(60);
    expect(together.reinforcements[0]).toMatchObject({ arrived: false });
    expect(together.reports[0].payload).toHaveProperty("allyLosses.ally");

    // Overdue: a base is never settled past it, and a settle doesn't station them by itself.
    rows.set("ally>host", { ...rows.get("ally>host")!, arrivesAt: at(59) });
    expect((await settledAt(60)).reports[0].payload).not.toHaveProperty("allyLosses");
    rows.set("ally>host", { ...rows.get("ally>host")!, arrived: true });
    expect((await settledAt(60)).reports[0].payload).toHaveProperty("allyLosses.ally");
});

it("settles two bases reinforcing each other while both are attacked", async () => {
    base("east", 0, { "unit-a": 10 });
    base("west", 6, { "unit-a": 10 });
    base("raider", -6, { "unit-a": 4 });
    base("other", 12, { "unit-a": 4 });
    await reinforce("east", "west", { "unit-a": 5 }, 0);
    await reinforce("west", "east", { "unit-a": 5 }, 0);
    await attack("raider", "east", { "unit-a": 4 }, 10);
    await attack("other", "west", { "unit-a": 4 }, 10);
    for (const id of ["east", "west"]) {
        const recalled = recallReinforcement(
            rows.get(`${id}>${id === "east" ? "west" : "east"}`)!,
            at(100)
        );
        rows.set(recalled.id, recalled);
    }

    const east = await read("east", 200);
    const west = await read("west", 200);
    expect(east.reports.map((report) => report.type).toSorted()).toEqual([
        "base.attacked",
        "garrison.fought",
    ]);
    expect(west.reports.map((report) => report.type).toSorted()).toEqual([
        "base.attacked",
        "garrison.fought",
    ]);
    save(west);
    expect((await read("east", 200)).units).toEqual(east.units);
});

/** Three allies, a minute's march apart, each with troops at both others since `at(60)`. */
async function circle() {
    const ids = ["east", "west", "north"];
    for (const [index, id] of ids.entries()) {
        base(id, index * 6, { "unit-a": 50 });
        world.set(id, { ...world.get(id)!, position: { x: (index % 2) * 6, y: index * 3 } });
    }
    for (const id of ids) {
        for (const host of ids.filter((other) => other !== id)) {
            await reinforce(id, host, { "unit-a": 5 }, 0);
        }
    }
    return ids;
}

/** How often a settle of the base at `seconds` loads another one. */
async function loadsOf(id: string, seconds: number) {
    let loads = 0;
    const counting: SettleSources = {
        ...sources,
        base: (baseId) => {
            loads += 1;
            return sources.base(baseId);
        },
    };
    // Once the list has processed what arrived by then.
    await read(id, seconds);
    const settled = await settleWith(pack, counting, get(id)!, at(seconds));
    return { loads, settled };
}

it("settles bases that garrison each other without their hosts, however long it was", async () => {
    await circle();

    expect((await loadsOf("east", 12 * 3600)).loads).toBe(0);
});

/** Sends a rally of `leaderId` alone, a new base in an alliance of its own. Returns its landing. */
function rallyOn(targetId: string, leaderId: string, army: Army, seconds: number): Date {
    const leader = base(leaderId, 40, army);
    stints.push({ baseId: leaderId, allianceId: leaderId, joinedAt: t0, leftAt: null });
    const { rally, attack: landing } = startBaseRally(
        pack,
        leader,
        { id: `rally of ${leaderId}`, target: get(targetId)!, waitSeconds: 60 },
        army,
        leaderId,
        at(seconds)
    );
    rallies.set(rally.id, { ...rally, joins: [] });
    const target = world.get(targetId)!;
    world.set(targetId, { ...target, incoming: [...target.incoming, landing] });
    return rally.arrivesAt;
}

it("loads a host once for each rally that landed there and isn't saved", async () => {
    const ids = await circle();
    const perHost = 8;
    for (let index = 0; index < 3 * perHost; index++) {
        rallyOn(ids[index % 3], `leader-${index}`, { "unit-a": 2 }, 200 + index * 100);
    }

    const { loads, settled } = await loadsOf("east", 12 * 3600);

    // Many ways lead from one of them to another, and there are far more ways than rallies.
    expect(loads).toBeLessThanOrEqual(3 * perHost);
    expect(settled.reports.filter(({ type }) => type === "garrison.fought")).toHaveLength(
        2 * perHost
    );
});

it("finds a fight that the host saves while the sender is settled", async () => {
    base("host", 0);
    base("ally", 6, { "unit-a": 1 });
    await reinforce("ally", "host", { "unit-a": 1 }, 0);
    await read("host", 60);
    const landsAt = rallyOn("host", "leader", { "unit-a": 50 }, 100);
    // Its save comes after the question which rallies aren't saved, and before the host is loaded.
    const racing: SettleSources = {
        ...sources,
        base: async (id) => {
            save(await settleWith(pack, sources, get(id)!, landsAt));
            return get(id);
        },
    };

    const settled = await settleWith(pack, racing, get("ally")!, landsAt);

    // They all fell, so the host doesn't hold them any more.
    expect(get("host")!.reinforcements).toEqual([]);
    expect(settled.reports).toMatchObject([
        { type: "garrison.fought", payload: { winner: "attacker", lost: { "unit-a": 1 } } },
    ]);
});

it.each([false, true])(
    "keeps a fight its sender was saved with on a server whose clock is behind (host saved: %s)",
    async (isHostSaved) => {
        base("host", 0, { "unit-a": 5 });
        base("ally", 6, { "unit-a": 20 });
        base("raider", -6, { "unit-a": 8 });
        await reinforce("ally", "host", { "unit-a": 20 }, 0);
        await attack("raider", "host", { "unit-a": 8 }, 10);

        // The fight is at 70; the server ahead saves the sender at 71, the one behind reads it at 69.
        const saved = await read("ally", 71);
        const survivors = reinforcementSurvivors(saved.reinforcements[0]);
        expect(survivors["unit-a"]).toBeLessThan(20);
        if (isHostSaved) {
            save(await read("host", 71));
        }
        save(saved);

        const behind = await read("ally", 69);
        expect(reinforcementSurvivors(behind.reinforcements[0])).toEqual(survivors);
        // Nothing is reported again.
        expect(behind.reports).toEqual(saved.reports);
    }
);
