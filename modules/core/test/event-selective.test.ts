import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    chooseSlotTemplate,
    createSchedule,
    findScheduledWindow,
    parseContentPack,
    scheduledWindows,
    windowsWithoutTemplate,
    type EventSchedule,
    type ScheduleRequest,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const theme = (id: string, on: string, durationSeconds = 3600) => ({
    id,
    durationSeconds,
    rules: [{ on, points: 1 }],
});
const pack = parseContentPack({
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
    research: load("research.json"),
    roles: load("roles.json"),
    events: [
        theme("gathering", "resource.gathered"),
        theme("building", "building.upgraded", 7200),
        theme("training", "unit.trained"),
    ],
    map: { ...load("map.json"), baseSize: 1 },
});

const HOUR = 3600;
const DAY = 24 * HOUR;
const start = new Date("2026-01-05T00:00:00Z");
const hours = (h: number) => new Date(start.getTime() + h * HOUR * 1000);

/** A daily window at 13:00 whose theme is chosen by 00:00 that day, gathering by default. */
const daily: ScheduleRequest = {
    templateId: "gathering",
    anchorAt: start,
    periodSeconds: DAY,
    slots: [
        {
            offsetSeconds: 13 * HOUR,
            options: ["gathering", "building", "training"],
            cutoffSeconds: 13 * HOUR,
        },
    ],
};
const created = createSchedule(pack, "daily", daily, hours(-1));

/** The template of the window starting on `day` at 13:00, as read at `at`. */
function templateOn(schedule: EventSchedule, day: number) {
    const startsAt = hours(day * 24 + 13);

    return findScheduledWindow(pack, schedule, `daily:${startsAt.toISOString()}`)?.templateId;
}

function choose(schedule: EventSchedule, templateId: string, at: Date): EventSchedule {
    const choice = chooseSlotTemplate(schedule, 13 * HOUR, templateId, at);

    return { ...schedule, choices: [...schedule.choices, choice] };
}

const withSlot = (slot: object) => () =>
    createSchedule(pack, "bad", { ...daily, slots: [{ offsetSeconds: 0, ...slot }] }, hours(-1));

describe("selective event slots", () => {
    it("run the slot's default before anything is chosen", () => {
        expect(created.choices).toEqual([]);
        expect(templateOn(created, 0)).toBe("gathering");
        expect(templateOn(created, 5)).toBe("gathering");
    });

    it("run a choice made before the cutoff, and every later window inherits it", () => {
        const schedule = choose(created, "training", hours(30));

        expect(templateOn(schedule, 0)).toBe("gathering");
        expect(templateOn(schedule, 1)).toBe("gathering");
        expect(templateOn(schedule, 2)).toBe("training");
        expect(templateOn(schedule, 9)).toBe("training");
    });

    it("freeze a window's template at its cutoff", () => {
        // Day 1's cutoff is 24:00; a choice at that instant or after counts from day 2.
        const atCutoff = choose(created, "training", hours(24));
        const before = choose(created, "training", hours(23.9));

        expect(templateOn(atCutoff, 1)).toBe("gathering");
        expect(templateOn(atCutoff, 2)).toBe("training");
        expect(templateOn(before, 1)).toBe("training");
    });

    it("use the latest choice before each window's cutoff", () => {
        const schedule = choose(
            choose(choose(created, "training", hours(1)), "building", hours(20)),
            "gathering",
            hours(30)
        );

        expect(templateOn(schedule, 0)).toBe("gathering");
        expect(templateOn(schedule, 1)).toBe("building");
        expect(templateOn(schedule, 2)).toBe("gathering");
    });

    it("give the window the chosen template's duration", () => {
        const schedule = choose(created, "building", hours(1));

        expect(scheduledWindows(pack, schedule, hours(37), hours(37))).toEqual([
            {
                id: `daily:${hours(37).toISOString()}`,
                templateId: "building",
                startsAt: hours(37),
                endsAt: hours(39),
                createdAt: hours(-1),
                worldIds: null,
            },
        ]);
        // Found from a time inside its two hours, though the default lasts one.
        expect(scheduledWindows(pack, schedule, hours(38.5), hours(38.5))).toHaveLength(1);
    });

    it("reject a choice for a slot that isn't selective or a template it doesn't offer", () => {
        const fixed = createSchedule(
            pack,
            "fixed",
            { ...daily, slots: [{ offsetSeconds: 0 }] },
            hours(-1)
        );

        expect(() => chooseSlotTemplate(fixed, 0, "training", hours(1))).toThrow(
            expect.objectContaining({ code: "INVALID_EVENT_CHOICE" })
        );
        expect(() => chooseSlotTemplate(created, 3600, "training", hours(1))).toThrow(
            expect.objectContaining({ code: "INVALID_EVENT_CHOICE" })
        );
        expect(() => chooseSlotTemplate(created, 13 * HOUR, "research", hours(1))).toThrow(
            expect.objectContaining({ code: "INVALID_EVENT_CHOICE" })
        );
    });

    it("reject bad options when the schedule is created", () => {
        expect(withSlot({ options: [] })).toThrow(
            expect.objectContaining({ code: "INVALID_EVENT_SCHEDULE" })
        );
        expect(withSlot({ options: ["gathering", "gathering"] })).toThrow(
            expect.objectContaining({ code: "INVALID_EVENT_SCHEDULE" })
        );
        // The default (the slot's template, else the schedule's) must be an option.
        expect(withSlot({ options: ["building", "training"] })).toThrow(
            expect.objectContaining({ code: "INVALID_EVENT_SCHEDULE" })
        );
        expect(withSlot({ options: ["gathering", "nope"] })).toThrow(
            expect.objectContaining({ code: "UNKNOWN_EVENT_TEMPLATE" })
        );
        expect(withSlot({ options: ["gathering"], cutoffSeconds: -1 })).toThrow(
            expect.objectContaining({ code: "INVALID_EVENT_SCHEDULE" })
        );
        expect(withSlot({ cutoffSeconds: 60 })).toThrow(
            expect.objectContaining({ code: "INVALID_EVENT_SCHEDULE" })
        );
        expect(
            withSlot({ templateId: "training", options: ["training", "building"] })().slots[0]
        ).toEqual({ offsetSeconds: 0, templateId: "training", options: ["training", "building"] });
    });
});

describe("windows without their template", () => {
    const withoutBuilding = { ...pack, events: pack.events.filter(({ id }) => id !== "building") };
    const startsOf = (schedule: EventSchedule, from: Date, to: Date) =>
        [...windowsWithoutTemplate(withoutBuilding, schedule, from, to)].map(({ startsAt }) =>
            startsAt.toISOString()
        );

    it("are listed by start, though their length is unknown, from the pack's choices", () => {
        // Building runs on days 1 and 2, then training.
        const chosen = choose(
            choose(created, "building", hours(12)),
            "training",
            hours(2 * 24 + 12)
        );

        expect(startsOf(chosen, start, hours(10 * 24))).toEqual([
            hours(24 + 13).toISOString(),
            hours(2 * 24 + 13).toISOString(),
        ]);
        expect(startsOf(chosen, hours(24 + 14), hours(10 * 24))).toEqual([
            hours(2 * 24 + 13).toISOString(),
        ]);
        expect(startsOf(chosen, start, hours(24 + 13))).toEqual([hours(24 + 13).toISOString()]);
        expect(
            [...windowsWithoutTemplate(withoutBuilding, chosen, start, hours(24 + 13))].map(
                ({ id }) => id
            )
        ).toEqual([`daily:${hours(24 + 13).toISOString()}`]);
    });

    it("end with the schedule, and are none while the pack has every template it names", () => {
        const building = choose(created, "building", hours(12));

        expect(startsOf({ ...building, untilAt: hours(3 * 24) }, start, hours(10 * 24))).toEqual([
            hours(24 + 13).toISOString(),
            hours(2 * 24 + 13).toISOString(),
        ]);
        expect([...windowsWithoutTemplate(pack, building, start, hours(10 * 24))]).toEqual([]);
        // Building is an option nobody chose.
        expect(startsOf(created, start, hours(10 * 24))).toEqual([]);
    });
});
