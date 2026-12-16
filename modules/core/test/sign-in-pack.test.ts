import { expect, it } from "vitest";

import { parseContentPack } from "../src/index.js";

const files = {
    resources: [{ id: "food", defaultStorage: 100 }],
    buildings: [],
    items: [{ id: "food-crate", effect: { type: "resources", amounts: { food: 10 } } }],
};

it("opts in independently of VIP and defaults to no grace and repeating the last day", () => {
    expect(parseContentPack(files).signIn).toBeUndefined();
    const days = [{ reward: { items: { "food-crate": 1 } } }, {}];
    expect(parseContentPack({ ...files, signIn: { days } }).signIn).toEqual({
        days: [{ reward: { items: { "food-crate": 1 }, resources: {} } }, {}],
        graceDays: 0,
        afterLast: "repeatLast",
    });
});

it.each([
    [{ days: [] }, /days/],
    [{ days: [{}], graceDays: -1 }, /graceDays/],
    [{ days: [{}], graceDays: 1.5 }, /graceDays/],
    [{ days: [{}], afterLast: "stop" }, /afterLast/],
    [{ days: [{ reward: {} }] }, /must grant/],
    [{ days: [{ reward: { resources: { missing: 1 } } }] }, /unknown resource/],
    [{ days: [{ reward: { items: { missing: 1 } } }] }, /unknown item/],
    [{ days: [{ vipPoints: 1.5 }] }, /vipPoints/],
    [{ days: [{ vipPoints: -1 }] }, /vipPoints/],
    [{ days: [{ vipPoints: 5 }] }, /require vip.json/],
])("rejects invalid sign-in configuration: %j", (signIn, error) => {
    expect(() => parseContentPack({ ...files, signIn })).toThrow(error);
});

it("accepts a cycling reward ladder with grace and VIP points", () => {
    const signIn = { days: [{ vipPoints: 5 }], graceDays: 2, afterLast: "cycle" };
    expect(parseContentPack({ ...files, vip: { levels: [{ points: 0 }] }, signIn }).signIn).toEqual(
        signIn
    );
});
