import { readFileSync } from "node:fs";

import { beforeEach, expect, it } from "vitest";

import {
    attackOf,
    foundColony,
    parseContentPack,
    recallReinforcement,
    settleWith,
    startAttack,
    startReinforcement,
    type Army,
    type AttackResult,
    type Colony,
    type Reinforcement,
    type SettleSources,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string) => JSON.parse(readFileSync(new URL(file, dir), "utf8"));
const pack = parseContentPack({
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
    map: load("map.json"),
    colony: { grants: { marches: 2 } },
});

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);

/** Colonies without their deployments, and the shared deployment rows, as Postgres holds them. */
let world: Map<string, Colony>;
let rows: Map<string, Reinforcement>;
let stored: Map<string, AttackResult>;
const sources: SettleSources = {
    colony: async (id) => get(id),
    spawnArrivals: async () => [],
    transferArrivals: async () => [],
    scouts: { arrivals: async () => [], result: async () => null },
    rallies: async () => [],
    nodeArrivals: async () => [],
    attackResult: async (id) => stored.get(id) ?? null,
    memberships: async () => [],
    eventSchedules: async () => [],
    alliancePoints: async () => [],
    eventResults: async () => [],
};

// 2 × 2 colonies 6 tiles apart, centre to centre: 60 s each way.
function colony(id: string, y: number, units: Army = {}): Colony {
    const founded = { ...foundColony(pack, { id, accountId: id }, t0), position: { x: 0, y } };
    const created = {
        ...founded,
        units,
        buildings: { ...founded.buildings, hospital: 1 },
        formations: [{ army: units, defends: true }],
    };
    world.set(id, created);
    return created;
}

/** A colony as loaded: its own rows until saved home, hosted rows until saved past their end. */
function get(id: string): Colony | null {
    const found = world.get(id);
    if (!found) {
        return null;
    }
    const reinforcements = [...rows.values()].filter(
        (row) =>
            (row.senderColonyId === id && !row.returned) ||
            (row.hostColonyId === id && (!row.recall || row.recall.at > found.resourcesAt))
    );
    return { ...found, reinforcements };
}

const read = (id: string, seconds: number) => settleWith(pack, sources, get(id)!, at(seconds));

/** Saves like Postgres: hosts write defences, senders their returns and wipe-outs. */
function save(saved: Colony) {
    for (const landed of saved.incoming.filter((incoming) => incoming.result)) {
        stored.set(landed.marchId, landed.result!);
    }
    for (const row of saved.reinforcements) {
        const current = rows.get(row.id) ?? row;
        if (row.hostColonyId === saved.id) {
            rows.set(row.id, { ...current, defences: row.defences });
        } else {
            const closes = row.recall && (!current.recall || row.recall.at < current.recall.at);
            rows.set(row.id, {
                ...current,
                returned: row.returned,
                recall: closes ? row.recall : current.recall,
            });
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
    save(sent.colony);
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
});

it("defends with stationed allies, reports their losses, and brings back survivors and wounded", async () => {
    colony("host", 0, { "unit-a": 5 });
    colony("ally", 6, { "unit-a": 20 });
    colony("raider", -6, { "unit-a": 8 });
    await reinforce("ally", "host", { "unit-a": 20 }, 0);
    await attack("raider", "host", { "unit-a": 8 }, 10);

    const host = await read("host", 70);
    const landing = host.incoming[0].result;
    expect(landing).toMatchObject({ outcome: "fought", winner: "defender" });
    const [report] = host.reports;
    expect(report).toMatchObject({
        type: "colony.attacked",
        payload: { allyLosses: { ally: expect.any(Object) } },
    });
    const allyLost = fought(host.reinforcements[0]).lost;
    expect(allyLost["unit-a"]).toBeGreaterThan(0);

    // The sender reads the landing by replaying the host, then from what it saved: the same.
    const replayed = await read("ally", 80);
    save(host);
    const fromStore = await read("ally", 80);
    expect(fromStore.reports).toEqual(replayed.reports);
    expect(replayed.reports).toMatchObject([
        {
            id: "raider>host:ally>host",
            type: "garrison.fought",
            at: at(70),
            payload: {
                reinforcementId: "ally>host",
                hostColonyId: "host",
                attackerColonyId: "raider",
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
    colony("host", 0);
    colony("ally", 6, { "unit-a": 3 });
    colony("raider", -6, { "unit-a": 50 });
    await reinforce("ally", "host", { "unit-a": 3 }, 0);
    await attack("raider", "host", { "unit-a": 50 }, 10);

    const host = await read("host", 70);
    expect(host.incoming[0].result).toMatchObject({ outcome: "fought", winner: "attacker" });
    expect(host.reinforcements[0].recall).toEqual({ at: at(70), returnsAt: at(130) });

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

it("leaves out deployments still travelling or recalled before the landing", async () => {
    colony("host", 0, { "unit-a": 5 });
    colony("ally", 6, { "unit-a": 20 });
    colony("late", 12, { "unit-a": 20 });
    colony("raider", -6, { "unit-a": 8 });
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

it("settles two colonies reinforcing each other while both are attacked", async () => {
    colony("east", 0, { "unit-a": 10 });
    colony("west", 6, { "unit-a": 10 });
    colony("raider", -6, { "unit-a": 4 });
    colony("other", 12, { "unit-a": 4 });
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
        "colony.attacked",
        "garrison.fought",
    ]);
    expect(west.reports.map((report) => report.type).toSorted()).toEqual([
        "colony.attacked",
        "garrison.fought",
    ]);
    save(west);
    expect((await read("east", 200)).units).toEqual(east.units);
});
