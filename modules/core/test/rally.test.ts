import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    foundBase,
    joinRally,
    launchArrival,
    parseContentPack,
    rallyChangeTime,
    rallyLandingArrival,
    rallyLaunched,
    rallyStatusAt,
    recallRally,
    landAtSpawn,
    marchLanded,
    rallyLandingParticipants,
    settle,
    startBaseRally,
    startMarch,
    startSpawnRally,
    type Base,
    type MapPointState,
    type Membership,
    type Rally,
} from "../src/index.js";
import { launched } from "./launched-rally.js";

const directory = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string) => JSON.parse(readFileSync(new URL(file, directory), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    items: load("items.json"),
    map: { ...load("map.json"), baseSize: 1 },
    base: { rallyWaitSeconds: [60], grants: { marches: 1, marchSize: 20, rallySize: 25 } },
    encounters: [
        {
            id: "encounter-a",
            levels: [
                {
                    army: { "unit-a": 2 },
                    reward: { alpha: 300 },
                    items: { "speedup-1m": 1 },
                    rallyOnly: true,
                    rallyReward: { resources: { alpha: 7 }, items: { "crate-alpha": 2 } },
                },
                { army: { "unit-a": 5 } },
                { army: { "unit-a": 10 } },
            ],
        },
    ],
};
const pack = parseContentPack(files);
const epoch = Date.parse("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(epoch + seconds * 1000);
const army = { "unit-a": 10 };
const spawn = { id: "rally", launchId: "launch", spawnId: "spawn-1", waitSeconds: 60 };
const allianceId = "alliance";
const base = (id: string, y: number) => ({
    ...foundBase(pack, { id, accountId: id, homeWorldId: "world" }, at(0)),
    position: { x: 10, y },
    units: { "unit-a": 30 },
});

describe("base rally dispatch", () => {
    it("reserves each march and schedules one centre-to-centre attack at start", () => {
        const target = base("target", 10);
        const started = startBaseRally(
            pack,
            leader(),
            { id: "rally", launchId: "launch", target, waitSeconds: 60 },
            army,
            allianceId,
            at(0)
        );
        expect(started.attack).toMatchObject({ rallyId: "rally", arrivesAt: at(120) });
        expect(started.base.marches[0]).toMatchObject({
            targetBaseId: target.id,
            target: target.position,
            returnsAt: at(180),
        });
        const joined = joinRally(pack, joiner(), started.rally, "join", army, allianceId, at(5));
        expect(joined.base.marches[0]).toMatchObject({
            targetBaseId: target.id,
            arrivesAt: at(120),
            returnsAt: at(200),
        });
    });

    it("rejects allied and shielded targets and ends the sending bases' shields", () => {
        const target = base("target", 10);
        const perks = [{ itemId: "shield-1h", startedAt: at(0), endsAt: at(3600) }];
        const request = { id: "rally", launchId: "launch", target, waitSeconds: 60 };
        const sending = { ...leader(), perks };
        expect(() =>
            startBaseRally(pack, sending, { ...request, allied: true }, army, allianceId, at(1))
        ).toThrow(expect.objectContaining({ code: "ALLIED_TARGET" }));
        expect(() =>
            startBaseRally(
                pack,
                sending,
                { ...request, target: { ...target, perks } },
                army,
                allianceId,
                at(1)
            )
        ).toThrow(expect.objectContaining({ code: "TARGET_SHIELDED" }));
        const started = startBaseRally(pack, sending, request, army, allianceId, at(1));
        expect(started.base).toMatchObject({
            perks: [],
            beginnerProtectionForfeitedAt: at(1),
        });
        const joined = joinRally(
            pack,
            { ...joiner(), perks },
            started.rally,
            "join",
            army,
            allianceId,
            at(5)
        );
        expect(joined.base).toMatchObject({
            perks: [],
            beginnerProtectionForfeitedAt: at(5),
        });
    });
});
const leader = () => base("leader", 4);
const joiner = () => base("joiner", 2);
const stints: Array<Membership> = ["leader", "joiner"].map((baseId) => ({
    baseId,
    allianceId,
    joinedAt: at(-1),
    leftAt: null,
}));
const replays = (rally: Rally) => new Map([[rally.id, rally]]);

/** The rally's landing at its spawn, with the bases in it settled to that and changed by it. */
function landed(rally: Rally, bases: Array<Base>, before: MapPointState | null = null) {
    const attack = {
        leaderBaseId: rally.leader.baseId,
        attackers: rallyLandingParticipants(rally),
    };
    const { arrivesAt } = rally;
    const { results, state } = landAtSpawn(pack, spawn.spawnId, before, attack, arrivesAt);
    const baseIds = attack.attackers.map(({ baseId }) => baseId);
    return {
        state,
        bases: bases.map((sent) => {
            const settled = settle(pack, sent, arrivesAt, { rallies: replays(rally) });
            const [march] = settled.marches;
            return marchLanded(pack, settled, march, results.get(sent.id)!, baseIds);
        }),
    };
}

describe("spawn rallies", () => {
    it("lands once for everybody, then pays each owner on their own return", () => {
        expect(() => startMarch(pack, leader(), spawn, army, at(0))).toThrow(
            expect.objectContaining({ code: "RALLY_REQUIRED" })
        );
        const started = startSpawnRally(pack, leader(), spawn, army, allianceId, at(0));
        const joined = joinRally(pack, joiner(), started.rally, "join", army, allianceId, at(5));
        const rally = launched({ ...started.rally, joins: [joined.join] }, stints);
        const { state, bases } = landed(rally, [started.base, joined.base]);
        const [leading, joining] = bases;

        expect(state).toEqual({ asOf: at(120), backAt: at(420), left: null, holder: null });
        expect(settle(pack, leading, at(179)).reports).toEqual([]);
        const leaderHome = settle(pack, leading, at(180));
        expect(leaderHome.reports[0]).toMatchObject({
            type: "march.fought",
            at: at(180),
            profileBaseIds: ["leader", "joiner"],
            payload: { rallyId: "rally", reward: { alpha: 7, items: { "crate-alpha": 2 } } },
        });
        expect(settle(pack, joining, at(180)).reports).toEqual([]);
        const joinerHome = settle(pack, joining, at(200));
        expect(joinerHome.reports[0]).toMatchObject({
            type: "march.fought",
            at: at(200),
            payload: { rallyId: "rally", reward: { alpha: 7, items: { "crate-alpha": 2 } } },
        });
        expect(settle(pack, joinerHome, at(201)).reports).toEqual(joinerHome.reports);
    });

    it("finds nothing together at a spawn that is gone", () => {
        const { base: sent, rally } = startSpawnRally(
            pack,
            leader(),
            spawn,
            army,
            allianceId,
            at(0)
        );
        const gone = { asOf: at(100), backAt: at(121) };
        const { state, bases } = landed(launched(rally, stints), [sent], gone);

        expect(state).toBeNull();
        expect(settle(pack, bases[0], at(180))).toMatchObject({
            units: { "unit-a": 30 },
            reports: [{ type: "march.no-target" }],
        });
    });

    it("checks alliance, wait, slot, capacity, once-only and travel at dispatch", () => {
        const started = startSpawnRally(pack, leader(), spawn, army, allianceId, at(0));
        const join = (owner = joiner(), size = 10, from: string | null = allianceId, when = 5) =>
            joinRally(pack, owner, started.rally, "join", { "unit-a": size }, from, at(when));
        expect(() => startSpawnRally(pack, leader(), spawn, army, null, at(0))).toThrow(
            expect.objectContaining({ code: "NOT_IN_ALLIANCE" })
        );
        expect(() =>
            startSpawnRally(pack, leader(), { ...spawn, waitSeconds: 1 }, army, allianceId, at(0))
        ).toThrow(expect.objectContaining({ code: "INVALID_RALLY_WAIT" }));
        expect(() => join(joiner(), 10, null)).toThrow(
            expect.objectContaining({ code: "NOT_ALLIED" })
        );
        expect(() => join(leader())).toThrow(expect.objectContaining({ code: "OWN_RALLY" }));
        expect(() => join(joiner(), 10, allianceId, 41)).toThrow(
            expect.objectContaining({ code: "RALLY_TOO_FAR" })
        );
        expect(() => join(joiner(), 16)).toThrow(expect.objectContaining({ code: "RALLY_FULL" }));
        expect(() => join(joiner(), 21)).toThrow(
            expect.objectContaining({ code: "MARCH_SIZE_EXCEEDED" })
        );
        const joined = join(joiner(), 10, allianceId, 40);
        expect(() => startSpawnRally(pack, joined.base, spawn, army, allianceId, at(41))).toThrow(
            expect.objectContaining({ code: "MARCH_LIMIT_REACHED" })
        );
        const rally = { ...started.rally, joins: [{ ...joined.join, recalledAt: at(50) }] };
        expect(() => joinRally(pack, joiner(), rally, "another", army, allianceId, at(51))).toThrow(
            expect.objectContaining({ code: "ALREADY_JOINED" })
        );
    });

    it("counts what a server whose clock is ahead took, as it stands at its start", () => {
        const started = startSpawnRally(pack, leader(), spawn, army, allianceId, at(0));
        const joined = joinRally(pack, joiner(), started.rally, "join", army, allianceId, at(5));
        const rally = { ...started.rally, joins: [joined.join] };
        const roster = (current: Rally, seconds: number) =>
            rallyStatusAt(current, at(seconds))?.participantBaseIds;

        expect(rallyStatusAt(rally, at(-30))).toEqual(rallyStatusAt(rally, at(5)));
        expect(roster(rally, 0)).toEqual(["leader", "joiner"]);
        // The space it takes is taken for a server that is behind, too.
        expect(() =>
            joinRally(pack, base("late", 6), rally, "late", army, allianceId, at(4))
        ).toThrow(expect.objectContaining({ code: "RALLY_FULL" }));

        // A server that is behind can recall it, and nobody shows it then, whatever their clock.
        const recalled = recallRally(rally, "joiner", at(4));
        const cancelled = recallRally(rally, "leader", at(-1));
        for (const seconds of [-30, 4, 5, 50, 90]) {
            expect(roster(recalled, seconds)).toEqual(["leader"]);
            expect(roster(cancelled, seconds)).toBeUndefined();
        }
        // One that a server ahead dated later than now counts at once, too.
        expect(roster(recallRally(rally, "joiner", at(9)), 6)).toEqual(["leader"]);
        // The leader's recall may also fall between their start and the join's.
        const between = recallRally(rally, "leader", at(4));
        for (const turned of [recalled, cancelled, between]) {
            const { units } = settle(pack, joined.base, at(5), { rallies: replays(turned) });
            expect(units).toEqual({ "unit-a": 30 });
        }
        expect(roster(rally, 119)).toEqual(["leader", "joiner"]);
        expect(roster(rally, 120)).toBeUndefined();
    });

    it("drops members at launch, not when reading or when the rally arrives", () => {
        const started = startSpawnRally(pack, leader(), spawn, army, allianceId, at(0));
        const joined = joinRally(pack, joiner(), started.rally, "join", army, allianceId, at(5));
        const rally = { ...started.rally, joins: [joined.join] };
        const history = [
            { ...stints[0], leftAt: at(100) },
            { ...stints[1], leftAt: at(50) },
        ];
        const left = launched(rally, history);
        const inputs = { rallies: replays(left) };
        expect(settle(pack, joined.base, at(79), inputs).units).toEqual({ "unit-a": 20 });
        expect(settle(pack, joined.base, at(80), inputs).reports[0]).toMatchObject({
            type: "march.recalled",
            at: at(80),
        });
        const { bases } = landed(left, [started.base]);
        expect(settle(pack, bases[0], at(180)).reports[0].type).toBe("march.fought");

        const cancelled = replays(launched(rally, [{ ...stints[0], leftAt: at(50) }, stints[1]]));
        expect(settle(pack, started.base, at(60), { rallies: cancelled }).units).toEqual({
            "unit-a": 30,
        });
    });

    it("puts its launch on the list with everyone still in it and its target", () => {
        const started = startSpawnRally(pack, leader(), spawn, army, allianceId, at(0));
        const joined = joinRally(pack, joiner(), started.rally, "join", army, allianceId, at(5));
        const rally = { ...started.rally, joins: [joined.join] };
        const launch = {
            id: "launch",
            // Not of the kind that a server without landings on the list would process.
            kind: "spawn-rally-launch",
            rank: 10,
            dueAt: at(60),
            detailId: "rally",
        };
        expect(launchArrival(rally)).toEqual({
            ...launch,
            baseIds: ["joiner", "leader"],
            point: { worldId: "world", pointId: "spawn:spawn-1" },
        });

        const position = { x: 0, y: 0 };
        const onBase = { ...rally, target: { baseId: "target", position } };
        expect(launchArrival(recallRally(onBase, "joiner", at(10)))).toEqual({
            ...launch,
            kind: "base-rally-launch",
            baseIds: ["leader", "target"],
            point: null,
        });
    });

    it("puts its landing on the list with those who set out and its target", () => {
        const { rally } = startSpawnRally(pack, leader(), spawn, army, allianceId, at(0));
        const landing = {
            id: "rally",
            kind: "spawn-rally-landing",
            rank: 40,
            dueAt: rally.arrivesAt,
            baseIds: ["joiner", "leader"],
            point: { worldId: "world", pointId: "spawn:spawn-1" },
            detailId: "rally",
        };
        expect(rallyLandingArrival(rally, ["leader", "joiner"])).toEqual(landing);

        const onBase = { ...rally, target: { baseId: "target", position: { x: 0, y: 0 } } };
        expect(rallyLandingArrival(onBase, ["leader", "joiner"])).toEqual({
            ...landing,
            kind: "rally-landing",
            rank: 50,
            baseIds: ["joiner", "leader", "target"],
            point: null,
        });
    });

    it("keeps the roster that its launch saved, and turns back only those it leaves behind", () => {
        const started = startSpawnRally(pack, leader(), spawn, army, allianceId, at(0));
        const joined = joinRally(pack, joiner(), started.rally, "join", army, allianceId, at(5));
        const rally = { ...started.rally, joins: [joined.join] };
        const left = launched(rally, [stints[0], { ...stints[1], leftAt: at(59) }]);
        const kept = launched(rally, [stints[0], { ...stints[1], leftAt: at(60) }]);

        expect(kept.roster).toEqual(["leader", "joiner"]);
        expect(left.roster).toEqual(["leader"]);
        expect(rallyLaunched(pack, started.base, left)).toBe(started.base);
        expect(rallyLaunched(pack, joined.base, kept)).toBe(joined.base);
        expect(rallyLaunched(pack, joined.base, left).marches[0]).toMatchObject({
            arrivesAt: at(60),
            returnsAt: at(80),
            result: { outcome: "recalled" },
        });
        // By a clock that hasn't reached the launch yet, too.
        expect(rallyStatusAt(left, at(59))).toMatchObject({
            phase: "marching",
            participantBaseIds: ["leader"],
        });
        expect(rallyChangeTime(rally, new Map(), at(58))).toEqual(at(58));
        // A base that asks to join, saved past a launch that isn't processed.
        expect(rallyChangeTime(rally, new Map([["late", at(60)]]), at(58))).toEqual(at(60));
        expect(rallyChangeTime(left, new Map(), at(58))).toEqual(at(60));
        expect(rallyChangeTime(left, new Map(), at(61))).toEqual(at(61));
        expect(rallyChangeTime(left, new Map([["leader", at(120)]]), at(61))).toEqual(at(120));
        // It has turned back: its landing is none of this rally.
        expect(rallyChangeTime(left, new Map([["joiner", at(120)]]), at(61))).toEqual(at(61));
    });

    it("gathers until its launch is processed, and never lands before", () => {
        const started = startSpawnRally(pack, leader(), spawn, army, allianceId, at(0));
        const { rally } = started;
        const inputs = { rallies: replays(rally) };

        expect(rallyStatusAt(rally, at(100))).toMatchObject({ phase: "gathering" });
        expect(settle(pack, started.base, at(100), inputs).marches[0].result).toBeNull();
        expect(() => rallyLandingParticipants(rally)).toThrow(
            "lands before its launch is processed"
        );
    });

    it("recalls individuals before launch and the whole rally on the way to the spawn", () => {
        const started = startSpawnRally(pack, leader(), spawn, army, allianceId, at(0));
        const joined = joinRally(pack, joiner(), started.rally, "join", army, allianceId, at(5));
        const rally = { ...started.rally, joins: [joined.join] };
        const recalled = recallRally(rally, "joiner", at(10));
        expect(
            settle(pack, joined.base, at(15), { rallies: replays(recalled) }).reports[0]
        ).toMatchObject({ type: "march.recalled", at: at(15) });
        const cancelled = recallRally(rally, "leader", at(30));
        expect(
            settle(pack, joined.base, at(50), { rallies: replays(cancelled) }).reports[0]
        ).toMatchObject({ type: "march.recalled", at: at(50) });
        expect(() => recallRally(rally, "joiner", at(70))).toThrow(
            expect.objectContaining({ code: "MARCH_NOT_RECALLABLE" })
        );
        const turned = recallRally(launched(rally, stints), "leader", at(90));
        expect(
            settle(pack, joined.base, at(140), { rallies: replays(turned) }).reports[0]
        ).toMatchObject({ type: "march.recalled", at: at(140) });
        expect(rallyLandingParticipants(turned)).toEqual([]);
    });

    it("rejects invalid rally pack options and reward references", () => {
        const level = files.encounters[0].levels[0];
        expect(() => parseContentPack({ ...files, base: { rallyWaitSeconds: [0] } })).toThrow();
        expect(() => parseContentPack({ ...files, base: { grants: { rallySize: -1 } } })).toThrow();
        for (const rallyReward of [{ resources: { missing: 1 } }, { items: { missing: 1 } }]) {
            expect(() =>
                parseContentPack({
                    ...files,
                    map: undefined,
                    encounters: [{ id: "encounter-a", levels: [{ ...level, rallyReward }] }],
                })
            ).toThrow();
        }
    });
});
