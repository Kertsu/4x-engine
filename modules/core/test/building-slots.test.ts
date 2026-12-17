import { describe, expect, it } from "vitest";

import {
    addSeconds,
    capsFor,
    foundBase,
    helpBuildUpgrade,
    parseContentPack,
    questStatuses,
    requestBuildHelp,
    settle,
    slotsUnlocked,
    startUpgrade,
    type Base,
    type BuildJob,
} from "../src/index.js";

const now = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => addSeconds(now, seconds);
const level = (buildSeconds: number, extra: object = {}) => ({ buildSeconds, ...extra });

const hall = { id: "hall", startingLevel: 1, levels: [level(0), level(10), level(10)] };
const barracks = {
    id: "barracks",
    levels: [
        level(60, { storage: { ore: 10 } }),
        level(60, { storage: { ore: 20 } }),
        level(60, { storage: { ore: 40 } }),
    ],
    slots: [{}, { requires: [{ buildingId: "hall", level: 2 }] }, {}],
};
const files = (buildings: Array<unknown>, extra: object = {}) => ({
    resources: [{ id: "ore", defaultStorage: 100 }],
    buildings,
    base: { grants: { buildQueues: 3 }, allianceBuildHelp: { secondsPerHelp: 10, maxHelpers: 2 } },
    ...extra,
});
const pack = parseContentPack(files([hall, barracks]));
const founded = foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now);
const baseWith = (buildings: Base["buildings"], buildQueue: Array<BuildJob> = []): Base => ({
    ...founded,
    buildings,
    buildQueue,
});
const build = (base: Base, buildingId: string, slot?: number, id = `job-${slot}`) =>
    startUpgrade(pack, base, { id, buildingId, ...(slot !== undefined && { slot }) }, now);
const code = (expected: string) => expect.objectContaining({ code: expected });
const invalid = code("INVALID_CONTENT_PACK");

describe("a building's slots in the pack", () => {
    it("are one open slot when the building has none, and slot 0 alone gets startingLevel", () => {
        const plain = parseContentPack(files([hall])).buildings[0];

        expect(plain.slots).toBeUndefined();
        expect(foundBase(parseContentPack(files([hall])), founded, now).buildings).toEqual({
            hall: [1],
        });
        expect(founded.buildings).toEqual({ hall: [1], barracks: [0, 0, 0] });
        const started = parseContentPack(files([hall, { ...barracks, startingLevel: 2 }]));
        expect(foundBase(started, founded, now).buildings.barracks).toEqual([2, 0, 0]);
    });

    it.each([
        ["no entry", []],
        ["an unknown key", [{ level: 1 }]],
        ["an unknown building", [{ requires: [{ buildingId: "tower", level: 1 }] }]],
        [
            "an anyOf with one option",
            [{ requires: [{ anyOf: [{ buildingId: "hall", level: 1 }] }] }],
        ],
        [
            "an anyOf naming an unknown research",
            [
                {
                    requires: [
                        {
                            anyOf: [
                                { buildingId: "hall", level: 1 },
                                { researchId: "study", level: 1 },
                            ],
                        },
                    ],
                },
            ],
        ],
    ])("are refused with %s", (_, slots) => {
        expect(() => parseContentPack(files([hall, { ...barracks, slots }]))).toThrow(invalid);
    });

    it("may need another instance of their own building", () => {
        const secondAfterFifth = [{}, { requires: [{ buildingId: "barracks", level: 3 }] }];

        expect(() =>
            parseContentPack(files([hall, { ...barracks, slots: secondAfterFifth }]))
        ).not.toThrow();
    });

    it.each([
        ["when no slot can be built first", [ownNeed(1), ownNeed(1)]],
        ["above the building's last level", [{}, ownNeed(4)]],
        ["in every option of an anyOf", [ownAnyOf(1), ownAnyOf(1)]],
    ])("are refused needing their own building %s", (_, slots) => {
        expect(() => parseContentPack(files([hall, { ...barracks, slots }]))).toThrow(
            /slot can never be built/
        );
    });

    it("accept a self-requirement that a starting level or another building can meet", () => {
        const startsBuilt = { ...barracks, startingLevel: 1, slots: [ownNeed(1), ownNeed(2)] };
        const orHall = [
            {
                requires: [
                    {
                        anyOf: [
                            { buildingId: "barracks", level: 1 },
                            { buildingId: "hall", level: 1 },
                        ],
                    },
                ],
            },
        ];

        expect(() => parseContentPack(files([hall, startsBuilt]))).not.toThrow();
        expect(() => parseContentPack(files([hall, { ...barracks, slots: orHall }]))).not.toThrow();
    });
});

describe("building a slot", () => {
    it("needs a slot for a building with several, and one the pack has", () => {
        expect(() => build(founded, "barracks")).toThrow(code("SLOT_REQUIRED"));
        for (const slot of [3, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
            expect(() => build(founded, "barracks", slot)).toThrow(code("UNKNOWN_SLOT"));
        }
    });

    it("takes slot 0 or none for a building with one, and no other", () => {
        expect(build(founded, "hall").buildQueue).toMatchObject([{ slot: 0, targetLevel: 2 }]);
        expect(build(founded, "hall", 0).buildQueue).toMatchObject([{ slot: 0, targetLevel: 2 }]);
        expect(() => build(founded, "hall", 1)).toThrow(code("UNKNOWN_SLOT"));
    });

    it("refuses a locked slot until its requires are met, and checks them only on 0→1", () => {
        expect(() => build(founded, "barracks", 1)).toThrow(code("PREREQUISITE_NOT_MET"));
        expect(() => build(founded, "barracks", 1)).toThrow("requires building hall level 2");

        const hallBuilt = settle(pack, build(founded, "hall"), at(10));
        expect(build(hallBuilt, "barracks", 1).buildQueue).toMatchObject([
            { buildingId: "barracks", slot: 1, targetLevel: 1 },
        ]);
        // Built while the hall was at 2, its next level needs nothing of the slot's.
        expect(
            build(baseWith({ hall: [1], barracks: [0, 1] }), "barracks", 1).buildQueue
        ).toMatchObject([{ slot: 1, targetLevel: 2 }]);
    });

    it("checks level 1's own requires together with the slot's", () => {
        const gated = {
            ...barracks,
            levels: [level(60, { requires: [{ buildingId: "hall", level: 3 }] }), level(60)],
        };
        const gatedPack = parseContentPack(files([hall, gated]));
        const start = (buildings: Base["buildings"], slot: number) => () =>
            startUpgrade(
                gatedPack,
                baseWith(buildings),
                { id: "job", buildingId: "barracks", slot },
                now
            );

        expect(start({ hall: [2] }, 1)).toThrow("requires building hall level 3");
        expect(start({ hall: [3] }, 1)).not.toThrow();
        expect(start({ hall: [2] }, 0)).toThrow("requires building hall level 3");
        // Past level 1 neither counts: level 2 requires nothing.
        expect(start({ hall: [1], barracks: [0, 1] }, 1)).not.toThrow();
    });

    it("builds slots in any order, with no hole for the slots between", () => {
        const base = baseWith({ hall: [1], barracks: [2] });
        const built = settle(pack, build(base, "barracks", 2), at(60));

        expect(built.buildings.barracks).toEqual([2, 0, 1]);
        expect(base.buildings.barracks).toEqual([2]);
    });

    it("upgrades different slots at once and each finishes on its own slot", () => {
        const base = baseWith({ hall: [2], barracks: [1, 0, 2] });
        const both = build(build(base, "barracks", 2), "barracks", 1);

        expect(both.buildQueue).toMatchObject([
            { slot: 2, targetLevel: 3 },
            { slot: 1, targetLevel: 1 },
        ]);
        const done = settle(pack, both, at(60));
        expect(done.buildings.barracks).toEqual([1, 1, 3]);
        expect(done.analytics.map(({ attributes }) => attributes)).toEqual([
            { buildingId: "barracks", slot: 2, level: 3 },
            { buildingId: "barracks", slot: 1, level: 1 },
        ]);
        // Every built instance counts.
        expect(capsFor(pack, done.buildings).ore).toBe(100 + 10 + 10 + 40);
    });

    it("refuses the same slot twice, and checks the queue first", () => {
        const base = baseWith({ hall: [2], barracks: [1] });
        const once = build(base, "barracks", 0);

        expect(() => build(once, "barracks", 0, "again")).toThrow(code("ALREADY_QUEUED"));
        expect(build(once, "barracks", 1).buildQueue).toHaveLength(2);

        const full = {
            ...once,
            buildQueue: [0, 1, 2].map((slot) => ({ ...once.buildQueue[0], slot })),
        };
        expect(() => build(full, "barracks", 0, "again")).toThrow(code("QUEUE_BUSY"));
        expect(() => build(full, "barracks", 9, "again")).toThrow(code("UNKNOWN_SLOT"));
        expect(() => build(full, "barracks", undefined, "again")).toThrow(code("SLOT_REQUIRED"));
    });

    it("refuses a slot at its last level", () => {
        expect(() => build(baseWith({ hall: [2], barracks: [0, 3] }), "barracks", 1)).toThrow(
            code("MAX_LEVEL_REACHED")
        );
    });
});

describe("a pack whose slots changed under a saved base", () => {
    it("reads the slots it gained as unbuilt, and builds them", () => {
        const saved = baseWith({ hall: [2], barracks: [3] });

        expect(slotsUnlocked(pack, saved).barracks).toEqual([true, true, true]);
        expect(settle(pack, build(saved, "barracks", 1), at(60)).buildings.barracks).toEqual([
            3, 1,
        ]);
    });

    it("keeps counting the instances in slots it lost, which can't be built on", () => {
        const onePack = parseContentPack(files([hall, { ...barracks, slots: undefined }]));
        const saved = baseWith({ hall: [2], barracks: [1, 3, 0] });

        expect(capsFor(onePack, saved.buildings).ore).toBe(100 + 10 + 40);
        expect(slotsUnlocked(onePack, saved).barracks).toEqual([true, true, false]);
        for (const slot of [1, 2]) {
            expect(() =>
                startUpgrade(onePack, saved, { id: "job", buildingId: "barracks", slot }, now)
            ).toThrow(code("UNKNOWN_SLOT"));
        }
        expect(
            startUpgrade(onePack, saved, { id: "job", buildingId: "barracks" }, now).buildQueue
        ).toMatchObject([{ slot: 0, targetLevel: 2 }]);
    });
});

describe("slots unlocked", () => {
    it("shows a built slot, and an unbuilt one whose requirements are met", () => {
        expect(slotsUnlocked(pack, founded)).toEqual({
            hall: [true],
            barracks: [true, false, true],
        });
        expect(slotsUnlocked(pack, baseWith({ hall: [2] })).barracks).toEqual([true, true, true]);
        expect(slotsUnlocked(pack, baseWith({ hall: [1], barracks: [0, 2] })).barracks).toEqual([
            true,
            true,
            true,
        ]);
    });

    it("counts level 1's requires too", () => {
        const gated = {
            ...barracks,
            levels: [level(60, { requires: [{ buildingId: "hall", level: 3 }] })],
        };
        const gatedPack = parseContentPack(files([hall, gated]));

        expect(slotsUnlocked(gatedPack, baseWith({ hall: [2] })).barracks).toEqual([
            false,
            false,
            false,
        ]);
        expect(slotsUnlocked(gatedPack, baseWith({ hall: [3] })).barracks).toEqual([
            true,
            true,
            true,
        ]);
    });
});

const jobOf = (id: string, buildingId: string, slot: number, targetLevel: number): BuildJob => ({
    id,
    buildingId,
    slot,
    targetLevel,
    startedAt: now,
    endsAt: at(60),
});

describe("slots finishing at the same instant", () => {
    const questPack = parseContentPack(
        files([hall, barracks], {
            quests: {
                quests: [
                    {
                        id: "drill",
                        reset: "none",
                        requires: [{ buildingId: "hall", level: 2 }],
                        steps: [
                            {
                                count: {
                                    on: "building.upgraded",
                                    where: { buildingId: "barracks" },
                                    points: 1,
                                },
                                target: 5,
                                reward: { resources: { ore: 1 } },
                            },
                        ],
                    },
                ],
            },
        })
    );
    const hallJob = jobOf("hall", "hall", 0, 2);
    const slotJobs = [jobOf("first", "barracks", 0, 1), jobOf("second", "barracks", 2, 1)];
    const counted = (base: Base) => questStatuses(questPack, base, at(60))[0].steps[0];

    it("apply in the order they were queued, whichever slot", () => {
        const afterHall = settle(
            questPack,
            baseWith({ hall: [1] }, [hallJob, ...slotJobs]),
            at(60)
        );
        const beforeHall = settle(
            questPack,
            baseWith({ hall: [1] }, [...slotJobs, hallJob]),
            at(60)
        );

        expect(afterHall.buildings).toEqual(beforeHall.buildings);
        expect(afterHall.buildings.barracks).toEqual([1, 0, 1]);
        // The quest unlocks with the hall, so only upgrades applied after it count.
        expect(counted(afterHall)).toMatchObject({ points: 2 });
        expect(counted(beforeHall)).toMatchObject({ points: 0 });
        expect(afterHall.analytics.map(({ attributes }) => attributes.slot)).toEqual([0, 0, 2]);
        expect(beforeHall.analytics.map(({ attributes }) => attributes.slot)).toEqual([0, 2, 0]);
    });

    it("come out the same however the settle is split", () => {
        const base = baseWith({ hall: [1] }, [hallJob, ...slotJobs]);
        const atOnce = settle(questPack, base, at(120));
        const inSteps = settle(questPack, settle(questPack, base, at(59)), at(120));

        expect(inSteps.buildings).toEqual(atOnce.buildings);
        expect(inSteps.questProgress).toEqual(atOnce.questProgress);
        expect(inSteps.analytics).toEqual(atOnce.analytics);
    });
});

describe("build help on a slot", () => {
    const twoJobs = build(
        build(baseWith({ hall: [2], barracks: [1, 1] }), "barracks", 0),
        "barracks",
        1
    );
    const member = { requesterMembershipId: "membership" };

    it("finds the job of the slot named, of two with the same building and target level", () => {
        const { base, request } = requestBuildHelp(
            pack,
            twoJobs,
            { buildingId: "barracks", slot: 1, targetLevel: 2 },
            { ...member, requestId: "request" },
            now
        );

        expect(request).toMatchObject({ buildingId: "barracks", slot: 1, targetLevel: 2 });
        expect(base.buildQueue.map((job) => job.help?.requestId)).toEqual([undefined, "request"]);
        const helped = helpBuildUpgrade(pack, base, "request", "helper", now);
        expect(helped.buildQueue.map((job) => job.endsAt)).toEqual([at(60), at(50)]);
    });

    const ask = (target: { buildingId: string; slot?: number; targetLevel: number }) => () =>
        requestBuildHelp(pack, twoJobs, target, { ...member, requestId: "request" }, now);

    it("needs the slot as a build does", () => {
        expect(ask({ buildingId: "barracks", targetLevel: 2 })).toThrow(code("SLOT_REQUIRED"));
        expect(ask({ buildingId: "barracks", slot: 3, targetLevel: 2 })).toThrow(
            code("UNKNOWN_SLOT")
        );
        expect(ask({ buildingId: "barracks", slot: 2, targetLevel: 2 })).toThrow(
            code("UNKNOWN_ACTIVE_UPGRADE")
        );
        expect(ask({ buildingId: "tower", targetLevel: 2 })).toThrow(
            code("UNKNOWN_ACTIVE_UPGRADE")
        );
    });

    it("finds a new job of the same slot only by a new request", () => {
        const { base } = requestBuildHelp(
            pack,
            twoJobs,
            { buildingId: "barracks", slot: 1, targetLevel: 2 },
            { ...member, requestId: "old" },
            now
        );
        const next = startUpgrade(
            pack,
            settle(pack, base, at(60)),
            { id: "next", buildingId: "barracks", slot: 1 },
            at(60)
        );

        expect(() => helpBuildUpgrade(pack, next, "old", "helper", at(60))).toThrow(
            code("UNKNOWN_BUILD_HELP_REQUEST")
        );
        const renewed = requestBuildHelp(
            pack,
            next,
            { buildingId: "barracks", slot: 1, targetLevel: 3 },
            { ...member, requestId: "new" },
            at(60)
        );
        expect(renewed.request).toMatchObject({ slot: 1, targetLevel: 3 });
    });
});

function ownNeed(needed: number) {
    return { requires: [{ buildingId: "barracks", level: needed }] };
}

function ownAnyOf(needed: number) {
    return {
        requires: [
            {
                anyOf: [
                    { buildingId: "barracks", level: needed },
                    { buildingId: "barracks", level: needed + 1 },
                ],
            },
        ],
    };
}
