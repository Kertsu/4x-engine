import { expect, it } from "vitest";

import { parseContentPack } from "../src/index.js";

const files = { resources: [{ id: "food", defaultStorage: 100 }], buildings: [] };
const parse = (extra: object) => parseContentPack({ ...files, ...extra });

it.each([
    ["no file", undefined, { dayStartsAtHourUtc: 0, weekStartsOn: "monday" }],
    ["an empty file", {}, { dayStartsAtHourUtc: 0, weekStartsOn: "monday" }],
    [
        "only the hour",
        { dayStartsAtHourUtc: 23 },
        { dayStartsAtHourUtc: 23, weekStartsOn: "monday" },
    ],
    [
        "only the weekday",
        { weekStartsOn: "sunday" },
        { dayStartsAtHourUtc: 0, weekStartsOn: "sunday" },
    ],
])("fills in the defaults with %s", (_, time, expected) => {
    expect(parse({ time }).time).toEqual(expected);
});

it.each([
    [{ dayStartsAtHourUtc: -1 }, "time.dayStartsAtHourUtc"],
    [{ dayStartsAtHourUtc: 24 }, "time.dayStartsAtHourUtc"],
    [{ dayStartsAtHourUtc: 1.5 }, "time.dayStartsAtHourUtc"],
    [{ dayStartsAtHourUtc: "4" }, "time.dayStartsAtHourUtc"],
    [{ weekStartsOn: "Monday" }, "time.weekStartsOn"],
    [{ weekStartsOn: "tomorrow" }, "time.weekStartsOn"],
    [{ weekStartsAt: "monday" }, "weekStartsAt"],
])("rejects invalid time settings: %j", (time, place) => {
    expect(() => parse({ time })).toThrow(
        expect.objectContaining({
            code: "INVALID_CONTENT_PACK",
            message: expect.stringContaining(place),
        })
    );
});

it.each([
    [
        "vip.dayResetHourUtc",
        { vip: { levels: [{ points: 0 }], dayResetHourUtc: 0 } },
        "dayResetHourUtc moved to time.json; set dayStartsAtHourUtc there",
    ],
    [
        "quests.reset",
        { quests: { reset: {}, quests: [] } },
        "reset moved to time.json; set dayStartsAtHourUtc and weekStartsOn there",
    ],
])("rejects %s and names time.json, also next to one", (place, removed, problem) => {
    for (const time of [undefined, { dayStartsAtHourUtc: 4 }]) {
        expect(() => parse({ ...removed, time })).toThrow(
            `invalid content pack:\n✖ ${problem}\n  → at ${place}`
        );
    }
});
