import { expect, it } from "vitest";

import { parseContentPack } from "../src/index.js";

const files = {
    resources: [
        { id: "food", defaultStorage: 100 },
        { id: "gems", premium: true },
    ],
    buildings: [],
    items: [{ id: "food-crate", effect: { type: "resources", amounts: { food: 10 } } }],
};

const levels = [
    { points: 0 },
    {
        points: 10,
        grants: { marches: 1 },
        modifiers: [{ stat: "atk", percent: 10 }],
        effects: [{ type: "load", percent: 20 }],
        dailyReward: { resources: { food: 10 }, items: { "food-crate": 1 } },
    },
];

it("opts into VIP and defaults the shared reset to midnight UTC", () => {
    expect(parseContentPack(files).vip).toBeUndefined();
    expect(parseContentPack({ ...files, vip: { levels } }).vip).toEqual({
        dayResetHourUtc: 0,
        pointsPerPremiumSpent: {},
        levels: [{ points: 0, grants: {}, modifiers: [], effects: [] }, levels[1]],
    });
    expect(
        parseContentPack({ ...files, vip: { levels, dayResetHourUtc: 23 } }).vip?.dayResetHourUtc
    ).toBe(23);
});

it.each([
    { levels: [] },
    { levels: [{ points: 1 }] },
    { levels: [{ points: 0 }, { points: 10 }, { points: 10 }] },
    { levels: [{ points: 0 }, { points: 10 }, { points: 5 }] },
    { levels: [{ points: 0 }, { points: 1.5 }] },
    { levels, dayResetHourUtc: -1 },
    { levels, dayResetHourUtc: 24 },
    { levels, dayResetHourUtc: 1.5 },
])("rejects invalid VIP configuration: %j", (vip) => {
    expect(() => parseContentPack({ ...files, vip })).toThrow(/invalid content pack/);
});

it("accepts only declared premium resources for spend rates", () => {
    expect(
        parseContentPack({ ...files, vip: { levels, pointsPerPremiumSpent: { gems: 2 } } }).vip
            ?.pointsPerPremiumSpent
    ).toEqual({ gems: 2 });
    for (const pointsPerPremiumSpent of [{ food: 1 }, { missing: 1 }, { gems: -1 }]) {
        expect(() =>
            parseContentPack({ ...files, vip: { levels, pointsPerPremiumSpent } })
        ).toThrow(/pointsPerPremiumSpent/);
    }
});

it.each([
    [{ grants: { unknown: 1 } }, /grants/],
    [{ grants: { scouts: 1 } }, /scoutSpeed/],
    [{ grants: { transfers: 1 } }, /transferSpeed/],
    [{ modifiers: [{ stat: "atk", percent: 5, class: "missing" }] }, /no unit has class/],
    [{ effects: [{ type: "unknown", percent: 5 }] }, /effects/],
    [{ dailyReward: { resources: { missing: 1 } } }, /unknown resource/],
    [{ dailyReward: { items: { missing: 1 } } }, /unknown item/],
])("validates VIP bonus and reward references: %j", (bonuses, error) => {
    expect(() =>
        parseContentPack({ ...files, vip: { levels: [{ points: 0, ...bonuses }] } })
    ).toThrow(error);
});
