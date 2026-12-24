import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    foundBase,
    MAX_POWER,
    nodeArrivalOf,
    parseContentPack,
    powerOf,
    recallReinforcement,
    settle,
    startGather,
    withPower,
    type Base,
    type ContentPack,
    type ContentPackFiles,
    type March,
    type MarchResult,
    type Reinforcement,
} from "../src/index.js";

const directory = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string) => JSON.parse(readFileSync(new URL(file, directory), "utf8"));

const level = (power?: number) => ({ buildSeconds: 1, ...(power !== undefined && { power }) });
const study = (power?: number) => ({ researchSeconds: 1, ...(power !== undefined && { power }) });
const files = {
    resources: [{ id: "food", defaultStorage: 100 }],
    buildings: [
        { id: "hall", levels: [level(10), level(25), level(70)] },
        { id: "mine", levels: [level(1), level(4)], slots: [{}, {}, {}] },
        { id: "relic", levels: [level(1000), level(3000)], retired: true },
        { id: "shed", levels: [level()] },
    ],
    units: [
        { id: "guard", trainSeconds: 1, trainedIn: "hall", power: 2 },
        { id: "scale", trainSeconds: 1, trainedIn: "hall", power: 0.1 },
        { id: "relict", trainSeconds: 1, trainedIn: "hall", power: 50, retired: true },
        { id: "cook", trainSeconds: 1, trainedIn: "hall" },
    ],
    research: [
        { id: "steel", levels: [study(5), study(12)] },
        { id: "runes", levels: [study(400)], retired: true },
        { id: "baking", levels: [study()] },
    ],
} satisfies ContentPackFiles;
const pack = parseContentPack(files);
const start = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);

const base = (changes: Partial<Base>, from: ContentPack = pack): Base => ({
    ...foundBase(from, { id: "base", accountId: "account", homeWorldId: "world" }, start),
    ...changes,
});
const power = (changes: Partial<Base>) => powerOf(pack, base(changes));

const march = (changes: Partial<March>): March => ({
    id: crypto.randomUUID(),
    worldId: "world",
    spawnId: null,
    encounterId: null,
    level: null,
    targetBaseId: "target",
    nodeId: null,
    target: { x: 0, y: 0 },
    army: { guard: 10 },
    modifiers: [],
    gather: null,
    startedAt: start,
    arrivesAt: at(60),
    returnsAt: at(120),
    result: null,
    returned: false,
    ...changes,
});
const fought = (lost: number): MarchResult => ({
    outcome: "fought",
    winner: "attacker",
    rounds: 1,
    attackerLosses: { guard: lost },
    defenderLosses: {},
});
const deployment = (changes: Partial<Reinforcement>): Reinforcement => ({
    id: crypto.randomUUID(),
    senderBaseId: "base",
    hostBaseId: "ally",
    army: { guard: 10 },
    modifiers: [],
    startedAt: start,
    arrivesAt: at(60),
    recall: null,
    returned: false,
    defences: [],
    ...changes,
});
const defence = (lost: number) => ({
    attackId: crypto.randomUUID(),
    attackerBaseId: "raider",
    at: at(70),
    winner: "defender" as const,
    lost: { guard: lost },
});

/** The pack with only the guard, worth `value`. */
const sized = (value: number) =>
    parseContentPack({ ...files, units: [{ ...files.units[0], power: value }] });

/** The arrival rows of each base's first march. */
const arrivalsOf = (...bases: Array<Base>) =>
    bases.map((sender) => nodeArrivalOf(sender.id, sender.marches[0]));

/** The power of `count` guards worth `value` each. */
const powerWith = (value: number, count: number) =>
    powerOf(sized(value), base({ units: { guard: count } }));

describe("powerOf", () => {
    it("adds up units, buildings and research, and a new base's starting levels", () => {
        expect(power({})).toBe(0);
        expect(power({ units: { guard: 7 } })).toBe(14);
        expect(power({ buildings: { hall: [1] } })).toBe(10);
        expect(power({ research: { steel: 1 } })).toBe(5);
        expect(
            power({
                units: { guard: 7, cook: 9 },
                buildings: { hall: [1] },
                research: { steel: 1 },
            })
        ).toBe(29);

        const [hall, ...others] = files.buildings;
        const started = parseContentPack({
            ...files,
            buildings: [{ ...hall, startingLevel: 2 }, ...others],
        });
        expect(powerOf(started, base({}, started))).toBe(25);
    });

    it("takes a level's power as its whole worth, not on top of the levels below", () => {
        expect(power({ buildings: { hall: [3] } })).toBe(70);
        expect(power({ research: { steel: 2 } })).toBe(12);
    });

    it("counts each built instance of a building at its own level", () => {
        expect(power({ buildings: { mine: [2, 0, 1] } })).toBe(5);
        expect(power({ buildings: { mine: [2, 2, 2] } })).toBe(12);
    });

    it("counts retired units, buildings and research as before", () => {
        expect(power({ units: { relict: 2 } })).toBe(100);
        expect(power({ buildings: { relic: [2] } })).toBe(3000);
        expect(power({ research: { runes: 1 } })).toBe(400);
    });

    it("leaves out units in training, wounded ones and those healing", () => {
        const job = { id: "job", unitId: "guard", count: 5, startedAt: start, endsAt: at(60) };
        const busy = base({
            units: { guard: 1 },
            wounded: { guard: 5 },
            healQueue: [job],
            trainingQueue: [{ ...job, id: "other" }],
        });
        expect(powerOf(pack, busy)).toBe(2);
        // Both jobs end at 60: their units count from then on, the wounded still don't.
        expect(powerOf(pack, settle(pack, busy, at(60)))).toBe(22);
    });

    it("counts a march until it is home, without what fell where it landed", () => {
        const rally = { id: "rally", launchAt: at(30) };
        for (const [changes, expected] of [
            [{}, 20],
            [{ rally }, 20],
            [{ result: fought(4) }, 12],
            [{ result: fought(10) }, 0],
            [{ rally, result: fought(4) }, 12],
            [{ result: { outcome: "recalled" } }, 20],
            [{ result: { outcome: "no-target" } }, 20],
            [{ result: { outcome: "occupied" } }, 20],
            [{ result: { outcome: "gathered", gathered: {}, losses: { guard: 1 } } }, 18],
            // Its survivors are among the units at home again.
            [{ result: fought(4), returned: true }, 0],
        ] satisfies Array<[Partial<March>, number]>) {
            expect(power({ marches: [march(changes)] }), JSON.stringify(changes)).toBe(expected);
        }
        expect(power({ units: { guard: 1 }, marches: [march({}), march({})] })).toBe(42);
    });

    it("counts units sent to an ally until they are home, and none that others sent here", () => {
        const recall = { at: at(80), returnsAt: at(140) };
        for (const [changes, expected] of [
            [{}, 20],
            [{ defences: [defence(3), defence(2)] }, 10],
            [{ defences: [defence(3)], recall }, 14],
            [{ defences: [defence(10)], recall }, 0],
            [{ recall, returned: true }, 0],
            [{ senderBaseId: "ally", hostBaseId: "base" }, 0],
        ] satisfies Array<[Partial<Reinforcement>, number]>) {
            expect(power({ reinforcements: [deployment(changes)] }), JSON.stringify(changes)).toBe(
                expected
            );
        }
        const turned = recallReinforcement(deployment({}), at(30));
        expect(power({ reinforcements: [turned] })).toBe(20);
    });

    it("is 0 in a pack that sets none, whatever the base owns", () => {
        const plain = parseContentPack({
            resources: load("resources.json"),
            buildings: load("buildings.json"),
            units: load("units.json"),
        });
        const rich = base({ units: { "unit-a": 1000 }, buildings: { storehouse: [1] } }, plain);
        expect(powerOf(plain, rich)).toBe(0);
    });

    it("rounds the sum to three decimals, and a whole number up to MAX_POWER is exact", () => {
        expect(power({ units: { scale: 3 } })).toBe(0.3);
        expect(power({ units: { scale: 1, guard: 1 } })).toBe(2.1);

        expect(powerWith(0.0004, 1)).toBe(0);
        expect(powerWith(0.0004, 10)).toBe(0.004);
        expect(powerWith(1, MAX_POWER)).toBe(MAX_POWER);
        expect(powerWith(3, 1_000_000_000_001)).toBe(3_000_000_000_003);
        expect(powerWith(Number.MAX_VALUE, 1000)).toBe(MAX_POWER);
    });
});

it("withPower sets the power now and the time the base is settled to", () => {
    const old = { power: 7, powerAsOf: at(-60) };
    const saved = withPower(pack, base({ ...old, units: { guard: 1 }, resourcesAt: at(60) }));
    expect(saved).toMatchObject({ power: 2, powerAsOf: at(60) });
});

it.each([-1, -0.001, "5", null, Number.NaN, Infinity])("refuses a power of %s at boot", (value) => {
    const [unit] = files.units;
    const [hall] = files.buildings;
    const [steel] = files.research;
    for (const [changes, place] of [
        [{ units: [{ ...unit, power: value }] }, "units[0].power"],
        [
            { buildings: [{ ...hall, levels: [level(1), { ...level(), power: value }] }] },
            "buildings[0].levels[1].power",
        ],
        [
            { research: [{ ...steel, levels: [{ ...study(), power: value }] }] },
            "research[0].levels[0].power",
        ],
    ] as const) {
        expect(() => parseContentPack({ ...files, ...changes })).toThrow(place);
    }
});

describe("a march that holds a node", () => {
    const mapped = parseContentPack({
        resources: load("resources.json"),
        buildings: load("buildings.json"),
        units: load("units.json").map((unit: object) => ({ ...unit, power: 1 })),
        encounters: load("encounters.json"),
        items: load("items.json"),
        map: { ...load("map.json"), baseSize: 1 },
    });
    /** A base 60 s from node-1 whose whole army goes there at `seconds`. */
    const gatherer = (id: string, count: number, seconds: number) => {
        const founded = foundBase(mapped, { id, accountId: id, homeWorldId: "world" }, start);
        return startGather(
            mapped,
            { ...founded, position: { x: 6, y: 4 }, units: { "unit-a": count } },
            { id: `${id}-march`, nodeId: "node-1" },
            { "unit-a": count },
            at(seconds)
        );
    };
    it("counts for what it has left after each fight there, before it leaves", () => {
        // The first holds the node at 60, the second loses to it at 65, the third wins at 70.
        const [first, second, third] = [
            gatherer("first", 10, 0),
            gatherer("second", 6, 5),
            gatherer("third", 30, 10),
        ];
        const nodeArrivals = arrivalsOf(first, second, third);
        const powerAt = (sender: Base, seconds: number) =>
            powerOf(mapped, settle(mapped, sender, at(seconds), { nodeArrivals }));

        expect(powerAt(first, 64)).toBe(10);
        const held = settle(mapped, first, at(66), { nodeArrivals });
        expect(held.marches[0]).toMatchObject({ result: null, gather: { losses: {} } });
        const lost = held.marches[0].gather!.losses!["unit-a"];
        expect(lost).toBeGreaterThan(0);
        expect(powerOf(mapped, held)).toBe(10 - lost);
        expect(powerAt(second, 66)).toBe(0);
        expect(powerAt(first, 71)).toBe(0);

        // It took the node: what that cost is in no result yet.
        const taken = settle(mapped, third, at(71), { nodeArrivals });
        expect(taken.marches[0].result).toBeNull();
        const taking = taken.marches[0].gather!.losses!["unit-a"];
        expect(taking).toBeGreaterThan(0);
        expect(powerOf(mapped, taken)).toBe(30 - taking);

        // The units that come home are those it counted for.
        const home = settle(mapped, taken, at(10_000), { nodeArrivals });
        expect(home.marches[0].returned).toBe(true);
        expect(powerOf(mapped, home)).toBe(30 - taking);
    });

    it("keeps a loss it was saved with on a server whose clock is behind", () => {
        const [holder, raider] = [gatherer("holder", 10, 0), gatherer("raider", 6, 5)];
        const nodeArrivals = arrivalsOf(holder, raider);
        const saved = settle(mapped, holder, at(66), { nodeArrivals });

        const behind = settle(mapped, saved, at(64), { nodeArrivals });
        expect(powerOf(mapped, behind)).toBe(powerOf(mapped, saved));
        expect(behind.marches).toEqual(saved.marches);
    });

    it("counts what it lost before a last save that didn't know the march's fights", () => {
        // The server ahead saved the holder at 70, then the one behind sent the march, which took
        // the node at 60 and was attacked at 65. At 66 the one behind reports that fight.
        const [holder, raider] = [gatherer("holder", 10, 0), gatherer("raider", 6, 5)];
        const nodeArrivals = arrivalsOf(holder, raider);
        const settled = settle(mapped, { ...holder, resourcesAt: at(70) }, at(66), {
            nodeArrivals,
        });
        expect(settled.reports.map(({ type }) => type)).toEqual(["march.attacked"]);

        const caughtUp = settle(mapped, settled, at(71), { nodeArrivals });
        expect(powerOf(mapped, caughtUp)).toBeLessThan(10);
        expect(powerOf(mapped, settled)).toBe(powerOf(mapped, caughtUp));
    });

    it("stays as it is without a fight, so its row isn't written again", () => {
        const holder = gatherer("holder", 10, 0);
        const nodeArrivals = arrivalsOf(holder);
        const saved = settle(mapped, holder, at(61), { nodeArrivals });
        expect(saved.marches[0].gather).toEqual(holder.marches[0].gather);
        expect(settle(mapped, saved, at(62), { nodeArrivals }).marches).toEqual(saved.marches);
    });
});
