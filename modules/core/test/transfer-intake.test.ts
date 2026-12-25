import { describe, expect, it } from "vitest";

import {
    addSeconds,
    countIntake,
    foundBase,
    intakeAt,
    intakeLeftAt,
    intakeSourcesOf,
    parseContentPack,
    settle,
    startTransfer,
    type Base,
} from "../src/index.js";

const intake = (transferIntake: number) => ({ grants: { transferIntake } });
const step = { buildSeconds: 60 };
const plain = {
    resources: [
        { id: "wood", starting: 1000, defaultStorage: 1000 },
        { id: "food", starting: 1000, defaultStorage: 1000 },
    ],
    buildings: [
        { id: "hall", startingLevel: 1, levels: [step] },
        { id: "depot", levels: [step, step] },
    ],
    base: { grants: { transfers: 5 }, transferSpeed: 3600, transferTaxPercent: 25 },
    time: { dayStartsAtHourUtc: 4 },
};
const sources = {
    base: { base: { ...plain.base, grants: { ...plain.base.grants, transferIntake: 1 } } },
    building: {
        buildings: [
            plain.buildings[0],
            {
                id: "depot",
                levels: [
                    { ...step, ...intake(10) },
                    { ...step, ...intake(20) },
                ],
            },
        ],
    },
    research: { research: [{ id: "roads", levels: [{ researchSeconds: 60, ...intake(100) }] }] },
    role: { roles: [{ id: "trader", ...intake(1000) }] },
    perk: { items: [{ id: "permit", effect: { type: "perk", seconds: 60, ...intake(10_000) } }] },
    vip: { vip: { levels: [{ points: 0 }, { points: 10, ...intake(100_000) }] } },
};
type Source = keyof typeof sources;

const packWith = (...names: Array<Source>) =>
    parseContentPack(Object.assign({}, plain, ...names.map((name) => sources[name])));
const names: Array<Source> = ["base", "building", "research", "role", "perk", "vip"];
const every = packWith(...names);

/** The game's new day, which isn't midnight. */
const newDay = new Date("2026-01-02T04:00:00Z");
const dayBefore = new Date("2026-01-01T04:00:00Z");
const at = (seconds: number) => addSeconds(newDay, seconds);
const base: Base = {
    ...foundBase(every, { id: "base", accountId: "a", homeWorldId: "world" }, at(-60)),
    position: { x: 0, y: 0 },
};

describe("the limit", () => {
    it("adds up over every source, the same unsettled as settled", () => {
        const unsaved: Base = {
            ...base,
            buildings: { hall: [1], depot: [1] },
            role: "trader",
            vipPoints: 10,
            perks: [{ itemId: "permit", startedAt: at(-60), endsAt: at(10) }],
            buildQueue: [
                {
                    id: "b",
                    buildingId: "depot",
                    slot: 0,
                    targetLevel: 2,
                    startedAt: at(-60),
                    endsAt: at(20),
                },
            ],
            researchQueue: [
                {
                    id: "r",
                    researchId: "roads",
                    targetLevel: 1,
                    startedAt: at(-60),
                    endsAt: at(30),
                },
            ],
        };
        const { pack: narrowed } = intakeSourcesOf(every);

        const limits = [0, 9, 10, 20, 30].map((seconds) => {
            const now = at(seconds);
            const answers = [
                intakeLeftAt(every, unsaved, null, now),
                intakeLeftAt(narrowed, unsaved, null, now),
                intakeLeftAt(every, settle(every, unsaved, now), null, now),
            ];
            expect(new Set(answers).size, `after ${seconds} seconds`).toBe(1);
            return answers[0];
        });
        expect(limits).toEqual([111_011, 111_011, 101_011, 101_021, 101_121]);
    });

    it("leaves nothing when it fell below what was received, and is null without a source", () => {
        const counted = { day: newDay, received: 5 };
        expect(intakeLeftAt(packWith("base"), base, counted, at(1))).toBe(0);
        expect(intakeLeftAt(packWith(), base, counted, at(1))).toBeNull();
    });
});

describe("the count of a day", () => {
    const counted = { day: dayBefore, received: 7 };

    it("starts again at the game's new day, not at midnight", () => {
        const { time } = every;
        expect(intakeAt(time, counted, new Date("2026-01-02T00:00:00Z"))).toEqual(counted);
        expect(intakeAt(time, counted, at(-0.001))).toEqual(counted);
        expect(intakeAt(time, counted, newDay)).toEqual({ day: newDay, received: 0 });
        expect(intakeAt(time, null, newDay)).toEqual({ day: newDay, received: 0 });
    });

    it("stays at the new day for a clock that is behind", () => {
        const ahead = { day: newDay, received: 3 };
        expect(intakeAt(every.time, ahead, at(-5))).toEqual(ahead);
    });
});

describe("counting a shipment", () => {
    const building = packWith("building");
    /** With a limit of 20. */
    const receiver = { ...base, buildings: { hall: [1], depot: [2] } };
    const count = (received: number, delivered: Record<string, number>) =>
        countIntake(
            building,
            { base: receiver, counted: { day: newDay, received } },
            { delivered, sentAt: at(1) }
        );

    it("takes exactly the limit over all resources, and refuses one more", () => {
        expect(count(5, { wood: 10, food: 5 })).toEqual({ day: newDay, received: 20 });
        expect(() => count(5, { wood: 10, food: 6 })).toThrow(
            expect.objectContaining({
                code: "RECEIVER_INTAKE_REACHED",
                kind: "conflict",
                details: { intakeLeft: 15 },
            })
        );
    });

    it("counts without a limit too", () => {
        const counted = { day: newDay, received: 5 };
        const shipment = { delivered: { wood: 1_000_000 }, sentAt: at(1) };
        expect(countIntake(building, { base, counted }, shipment)).toEqual({
            day: newDay,
            received: 1_000_005,
        });
    });

    it("sends on the day it counts for when a clock ahead has started that day", () => {
        const now = at(-5);
        const send = (counted: { day: Date; received: number } | null) =>
            startTransfer(
                building,
                { ...base, id: "sender", resourcesAt: now },
                {
                    id: "shipment",
                    receiver: { ...receiver, position: { x: 3, y: 4 }, intake: counted },
                    allied: true,
                    transfers: [],
                },
                { wood: 4 },
                now
            ).transfer;
        const [early, late] = [send(null), send({ day: newDay, received: 3 })];

        expect(early.sentAt).toEqual(now);
        expect(send({ day: dayBefore, received: 3 }).sentAt).toEqual(now);
        expect(late.sentAt).toEqual(newDay);
        expect(late.arrivesAt).toEqual(addSeconds(early.arrivesAt, 5));
    });
});
