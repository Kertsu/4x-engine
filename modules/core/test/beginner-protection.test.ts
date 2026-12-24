import { describe, expect, it } from "vitest";

import {
    addSeconds,
    attackOf,
    beginnerProtectionAt,
    foundBase,
    grantsAt,
    joinRally,
    parseContentPack,
    recallMarch,
    recallScout,
    scoutResultAtArrival,
    settle,
    settleWith,
    startAttack,
    startBaseRally,
    startGather,
    startMarch,
    startReinforcement,
    startScout,
    startSpawnRally,
    startTransfer,
    startUpgrade,
    type Base,
    type ContentPack,
    type SettleSources,
} from "../src/index.js";
import { landAttacks } from "./attack-landings.js";

const DAY = 86_400;
const untilBuilding = { buildingId: "hall", level: 3 };
const files = {
    resources: [{ id: "wood", starting: 100, defaultStorage: 1000 }],
    buildings: [
        {
            id: "hall",
            startingLevel: 1,
            levels: [{ buildSeconds: 0 }, { buildSeconds: 60 }, { buildSeconds: 60 }],
            slots: [{}, {}],
        },
        { id: "barracks", levels: [{ buildSeconds: 60 }] },
    ],
    units: [
        {
            id: "guard",
            trainSeconds: 1,
            trainedIn: "barracks",
            stats: { hp: 1, atk: 1, load: 10 },
        },
    ],
    items: [{ id: "ward", effect: { type: "perk", seconds: 3600, grants: { shield: 1 } } }],
    encounters: [{ id: "camp", levels: [{ army: { guard: 1 } }] }],
    map: {
        width: 50,
        height: 50,
        secondsPerTile: 10,
        baseSize: 1,
        spawns: [{ id: "spawn", encounterId: "camp", level: 1, x: 9, y: 9, respawnSeconds: 60 }],
        nodes: [
            {
                id: "node",
                resource: "wood",
                amount: 100,
                ratePerHour: 10,
                x: 8,
                y: 8,
                respawnSeconds: 60,
            },
        ],
    },
};
const settings = {
    scoutSpeed: 360,
    transferSpeed: 360,
    rallyWaitSeconds: [60],
    grants: { marches: 5, scouts: 1, transfers: 1, garrisonCapacity: 100 },
};
/** The pack with this protection, or without any. */
const packWith = (beginnerProtection?: object) =>
    parseContentPack({ ...files, base: { ...settings, beginnerProtection } });
const pack = packWith({ seconds: DAY, untilBuilding });
const unprotecting = packWith();

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => addSeconds(t0, seconds);
const found = (id: string, x: number): Base => ({
    ...foundBase(pack, { id, accountId: id, homeWorldId: "world" }, t0),
    position: { x, y: 0 },
    units: { guard: 10 },
});
const old = (base: Base): Base => ({ ...base, foundedAt: null });
const beginner = found("beginner", 0);
/** Never protected, so that it can be attacked. */
const veteran = old(found("veteran", 6));
const army = { guard: 1 };

const isShielded = (base: Base, seconds: number, by: ContentPack = pack) =>
    grantsAt(by, settle(by, base, at(seconds)), at(seconds)).shield > 0;
const levels = (hall: Array<number>) => ({ ...beginner, buildings: { hall, barracks: [0] } });

describe("the pack's setting", () => {
    it("is optional, and so is its building", () => {
        expect(unprotecting.base.beginnerProtection).toBeUndefined();
        expect(packWith({ seconds: 5 }).base.beginnerProtection).toEqual({ seconds: 5 });
        expect(pack.base.beginnerProtection).toEqual({ seconds: DAY, untilBuilding });
    });

    it.each([
        [{}, "beginnerProtection.seconds"],
        [{ seconds: 0 }, "beginnerProtection.seconds"],
        [{ seconds: 1.5 }, "beginnerProtection.seconds"],
        [{ seconds: 315_360_001 }, "beginnerProtection.seconds"],
        [{ seconds: 5, days: 1 }, "days"],
        [{ seconds: 5, untilBuilding: { buildingId: "hall" } }, "untilBuilding.level"],
        [{ seconds: 5, untilBuilding: { buildingId: "hall", level: 0 } }, "untilBuilding.level"],
        [{ seconds: 5, untilBuilding: { ...untilBuilding, count: 2 } }, "count"],
        [{ seconds: 5, untilBuilding: { ...untilBuilding, buildingId: "x" } }, "unknown building"],
        [{ seconds: 5, untilBuilding: { ...untilBuilding, level: 4 } }, '"hall" has 3 levels'],
        [{ seconds: 5, untilBuilding: { ...untilBuilding, level: 1 } }, "already has"],
    ])("refuses %j", (setting, message) => {
        expect(() => packWith(setting)).toThrow(message);
    });
});

describe("how long it protects", () => {
    it("shields a new base for the pack's seconds, up to but not at the last", () => {
        expect(beginnerProtectionAt(pack, beginner, t0)).toEqual({
            active: true,
            endsAt: at(DAY),
            untilBuilding,
            forfeitedAt: null,
        });
        expect(isShielded(beginner, 0)).toBe(true);
        expect(isShielded(beginner, DAY - 1)).toBe(true);
        expect(isShielded(beginner, DAY)).toBe(false);
    });

    it("ends when any instance of the building finishes the level", () => {
        expect(isShielded(levels([2, 2]), 1)).toBe(true);
        expect(isShielded(levels([3, 0]), 1)).toBe(false);
        expect(isShielded(levels([1, 3]), 1)).toBe(false);

        const building = startUpgrade(
            pack,
            levels([2, 0]),
            { id: "job", buildingId: "hall", slot: 0 },
            t0
        );
        expect(isShielded(building, 59)).toBe(true);
        expect(isShielded(building, 60)).toBe(false);
    });

    it("lasts its seconds when the pack names no building", () => {
        const timed = packWith({ seconds: DAY });
        expect(beginnerProtectionAt(timed, beginner, t0)).toMatchObject({ untilBuilding: null });
        expect(isShielded(levels([3, 3]), 1, timed)).toBe(true);
    });

    it("covers no base without a founding time, and none in a pack without it", () => {
        expect(beginnerProtectionAt(pack, old(beginner), t0)).toBeNull();
        expect(isShielded(old(beginner), 0)).toBe(false);
        expect(beginnerProtectionAt(unprotecting, beginner, t0)).toBeNull();
        expect(isShielded(beginner, 0, unprotecting)).toBe(false);
    });

    it("stays wherever the base stands", () => {
        const moved = { ...beginner, mapWorldId: "another", position: { x: 30, y: 30 } };
        expect(isShielded(moved, 1)).toBe(true);
    });
});

it("refuses an attack, a rally and a scout on a protected base, until it ends", () => {
    const refused = expect.objectContaining({ code: "TARGET_SHIELDED" });
    const actions = [
        (now: Date) => startAttack(pack, veteran, { id: "march", target: beginner }, army, now),
        (now: Date) => rallyOn(beginner, veteran, now),
        (now: Date) => scoutOf(veteran, beginner, now),
    ];
    for (const act of actions) {
        expect(() => act(at(DAY - 1))).toThrow(refused);
        expect(() => act(at(DAY))).not.toThrow();
    }
});

const rallyOn = (target: Base, leader: Base, now: Date) =>
    startBaseRally(
        pack,
        leader,
        { id: "rally", launchId: "launch", target, waitSeconds: 60 },
        army,
        "alliance",
        now
    );
const scoutOf = (sender: Base, target: Base, now: Date) =>
    startScout(pack, sender, { id: "scout", target, allied: false, scouts: [] }, now);
const attackFrom = (base: Base, now: Date) =>
    startAttack(pack, base, { id: "march", target: veteran }, army, now);

const joinRallyOnBase = () => {
    const { rally } = rallyOn(veteran, old(found("leader", 1)), at(5));
    return joinRally(pack, beginner, rally, "join", army, "alliance", at(10)).base;
};

describe("the forfeit", () => {
    it.each([
        ["an attack", () => attackFrom(beginner, at(10))],
        ["a scout", () => scoutOf(beginner, veteran, at(10)).base],
        ["starting a rally on a base", () => rallyOn(veteran, beginner, at(10)).base],
        ["joining a rally on a base", joinRallyOnBase],
    ])("comes with %s, at that moment", (_, act) => {
        const base = act();
        expect(beginnerProtectionAt(pack, base, at(10))).toMatchObject({
            active: false,
            endsAt: at(DAY),
            forfeitedAt: at(10),
        });
        expect(isShielded(base, 10)).toBe(false);
    });

    it("isn't made by troops sent to a spawn, a node or an ally, nor by a transfer", () => {
        const spawnRally = (leader: Base) =>
            startSpawnRally(
                pack,
                leader,
                { id: "rally", launchId: "launch", spawnId: "spawn", waitSeconds: 60 },
                army,
                "alliance",
                t0
            );
        const { rally } = spawnRally(found("leader", 1));
        const ally = { id: "ally", host: veteran, allied: true };
        const kept = [
            startMarch(pack, beginner, { id: "march", spawnId: "spawn" }, army, t0),
            startGather(pack, beginner, { id: "march", nodeId: "node" }, army, t0),
            spawnRally(beginner).base,
            joinRally(pack, beginner, rally, "join", army, "alliance", t0).base,
            startReinforcement(pack, beginner, ally, army, t0).base,
            startTransfer(
                pack,
                beginner,
                { id: "ship", receiver: veteran, allied: true, transfers: [] },
                { wood: 1 },
                t0
            ).base,
        ];
        for (const base of kept) {
            expect(beginnerProtectionAt(pack, base, t0)).toMatchObject({
                active: true,
                forfeitedAt: null,
            });
        }
    });

    it("isn't undone by calling the troops or the scout back", () => {
        const sent = attackFrom(beginner, at(10));
        for (const mode of ["walk", "instant"] as const) {
            const back = settle(pack, recallMarch(pack, sent, "march", at(11), mode), at(DAY / 2));
            expect(back.units).toEqual({ guard: 10 });
            expect(isShielded(back, DAY / 2)).toBe(false);
        }

        const { base, scout } = scoutOf(beginner, veteran, at(10));
        recallScout(scout, at(11));
        expect(isShielded(base, DAY / 2)).toBe(false);
    });

    it("keeps the time of the first one", () => {
        const twice = scoutOf(attackFrom(beginner, at(10)), veteran, at(20)).base;
        expect(twice.beginnerProtectionForfeitedAt).toEqual(at(10));
    });

    it("ends shield perks with it, and leaves other shields", () => {
        const perks = [{ itemId: "ward", startedAt: t0, endsAt: at(3600) }];
        expect(attackFrom({ ...beginner, perks }, at(10))).toMatchObject({
            perks: [],
            beginnerProtectionForfeitedAt: at(10),
        });
        const walled = parseContentPack({ ...files, base: { ...settings, grants: { shield: 1 } } });
        expect(isShielded(attackFrom(beginner, at(10)), 10, walled)).toBe(true);
    });
});

const sources = (bases: Array<Base>): SettleSources => ({
    base: async (id) => bases.find((base) => base.id === id) ?? null,
    spawnArrivals: async () => [],
    transferArrivals: async () => [],
    scouts: { arrivals: async () => [], result: async () => null },
    rallies: async () => [],
    nodeArrivals: async () => [],
    attackResult: async () => null,
    memberships: async () => [],
    eventSchedules: async () => [],
    savedWindows: async () => [],
    alliancePoints: async () => [],
});

const building = (endsAt: Date): Base => ({
    ...levels([2, 0]),
    buildQueue: [{ id: "job", buildingId: "hall", slot: 1, targetLevel: 3, startedAt: t0, endsAt }],
});

const forfeitedAt = (seconds: number) => ({
    ...beginner,
    beginnerProtectionForfeitedAt: at(seconds),
});

/** Both as they are saved when everything on the list was processed for a day. */
async function landed(running: ContentPack, attacker: Base, target: Base): Promise<[Base, Base]> {
    const world = new Map([attacker, target].map((base) => [base.id, base]));
    await landAttacks(
        {
            pack: running,
            sources: sources([attacker, target]),
            ids: () => world.keys(),
            load: (id) => world.get(id)!,
            save: (base) => world.set(base.id, base),
        },
        at(DAY)
    );
    return [world.get(attacker.id)!, world.get(target.id)!];
}

/** The march's result as each side has it, once it landed. */
async function resultOf(defender: Base) {
    const attacker = startAttack(
        unprotecting,
        veteran,
        { id: "march", target: beginner },
        army,
        t0
    );
    const march = attacker.marches[0];
    expect(march.arrivesAt).toEqual(at(60));
    const target = { ...defender, incoming: [attackOf(unprotecting, attacker, march)] };
    const [attacking, defending] = await landed(pack, attacker, target);

    const { result } = attacking.marches[0];
    expect(defending.reports).toMatchObject([{ type: "base.attacked", payload: { result } }]);
    return result?.outcome;
}

/**
 * Protection starting while a march is on its way takes a new pack, since none can be sent at a
 * protected base: the attack is sent with a pack that has none, and lands 60 s later with one.
 */
describe("a march that lands", () => {
    it("finds the base as it was protected then, however late it is replayed", async () => {
        expect(await resultOf(beginner)).toBe("no-target");
        expect(await resultOf(old(beginner))).toBe("fought");
        expect(await resultOf({ ...beginner, foundedAt: at(61 - DAY) })).toBe("no-target");
        expect(await resultOf({ ...beginner, foundedAt: at(60 - DAY) })).toBe("fought");
    });

    it("fights once the building finished, also in the very same millisecond", async () => {
        expect(await resultOf(building(at(59)))).toBe("fought");
        expect(await resultOf(building(at(60)))).toBe("fought");
        expect(await resultOf(building(new Date(at(60).getTime() + 1)))).toBe("no-target");
    });

    it("counts a forfeit from its own moment on", async () => {
        expect(await resultOf(forfeitedAt(59))).toBe("fought");
        expect(await resultOf(forfeitedAt(61))).toBe("no-target");
    });

    it("comes before an action of the base in the same millisecond", () => {
        const attacker = startAttack(
            unprotecting,
            veteran,
            { id: "march", target: beginner },
            army,
            t0
        );
        const target = {
            ...beginner,
            incoming: [attackOf(unprotecting, attacker, attacker.marches[0])],
        };
        const acted = attackFrom(settle(pack, target, at(60), { landing: ["march"] }), at(60));
        expect(acted.incoming[0].result).toEqual({ outcome: "no-target" });
        expect(isShielded(acted, 60)).toBe(false);
    });

    it("judges a scout the same way", () => {
        const landing = (base: Base) =>
            scoutResultAtArrival(
                pack,
                settle(pack, base, at(60)),
                { senderBaseId: "veteran", targetBaseId: "beginner", arrivesAt: at(60) },
                { allied: () => false, senderScoutDetail: 0 }
            ).outcome;
        expect(landing(beginner)).toBe("blocked");
        expect(landing(building(at(61)))).toBe("blocked");
        expect(landing(building(at(60)))).toBe("scouted");
    });
});

describe("a later pack", () => {
    it("decides by its own numbers, from the founding on", () => {
        const longer = packWith({ seconds: 2 * DAY, untilBuilding });
        expect(isShielded(beginner, DAY, longer)).toBe(true);
        expect(isShielded(beginner, 5, packWith({ seconds: 5 }))).toBe(false);

        const lower = packWith({ seconds: DAY, untilBuilding: { ...untilBuilding, level: 2 } });
        expect(isShielded(levels([2, 0]), 1, lower)).toBe(false);
        expect(isShielded(levels([2, 0]), 1)).toBe(true);
    });

    it("changes neither side of a battle that landed before it", async () => {
        const order = { id: "march", target: beginner };
        const attacker = startAttack(unprotecting, veteran, order, army, t0);
        const target = {
            ...beginner,
            incoming: [attackOf(unprotecting, attacker, attacker.marches[0])],
        };
        const [attacking, defending] = await landed(unprotecting, attacker, target);
        const read = sources([attacking, defending]);

        // Each is read again only once the new pack is live, which protects the target then.
        const home = await settleWith(pack, read, attacking, at(DAY / 2));
        const robbed = await settleWith(pack, read, defending, at(DAY / 2));

        expect(isShielded(robbed, 60)).toBe(true);
        const { result, returned } = home.marches[0];
        expect(result).toMatchObject({ outcome: "fought", loot: { wood: 10 } });
        expect(returned).toBe(true);
        expect(robbed.reports).toMatchObject([{ payload: { result, lost: { wood: 10 } } }]);
        expect(home.resources.wood + robbed.resources.wood).toBe(
            veteran.resources.wood + beginner.resources.wood
        );
    });

    it("never brings back what was forfeited, also while the pack had no protection", () => {
        const sent = startAttack(
            unprotecting,
            beginner,
            { id: "march", target: veteran },
            army,
            at(10)
        );
        const longer = packWith({ seconds: 2 * DAY });
        expect(isShielded(sent, 20)).toBe(false);
        expect(isShielded(sent, 20, longer)).toBe(false);
    });
});
