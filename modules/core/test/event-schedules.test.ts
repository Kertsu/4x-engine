import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    claimEndsAt,
    createSchedule,
    findScheduledWindow,
    foundBase,
    frozenClaimEndsAt,
    parseContentPack,
    scheduledWindowId,
    scheduledWindows,
    settle,
    stopSchedule,
    type Base,
    type EventSchedule,
    type ScheduleRequest,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const theme = (id: string, on: string) => ({
    id,
    durationSeconds: 3600,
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
        theme("building", "building.upgraded"),
        theme("training", "unit.trained"),
        theme("research", "research.completed"),
    ],
    map: { ...load("map.json"), baseSize: 1 },
});

const HOUR = 3600;
const WEEK = 7 * 24 * HOUR;
// A Monday.
const monday = new Date("2026-01-05T00:00:00Z");
const hours = (h: number) => new Date(monday.getTime() + h * HOUR * 1000);

/**
 * One weekday of an event calendar: 1-hour themed slots in an 8-slot pattern that repeats every
 * 8 hours, so 24 slots a day, and the whole thing repeats weekly.
 */
const weekday = (day: number, pattern: Array<string>): ScheduleRequest => ({
    templateId: pattern[0],
    anchorAt: hours(day * 24),
    periodSeconds: WEEK,
    slots: Array.from({ length: 24 }, (_, hour) => ({
        offsetSeconds: hour * HOUR,
        templateId: pattern[hour % pattern.length],
    })),
});
const mondayPattern = ["gathering", "building", "training", "research"].flatMap((t) => [t, t]);
const tuesdayPattern = ["research", "training", "building", "gathering"].flatMap((t) => [t, t]);
const calendar = [
    createSchedule(pack, "mon", weekday(0, mondayPattern), monday),
    createSchedule(pack, "tue", weekday(1, tuesdayPattern), monday),
];

describe("event schedules", () => {
    it("express a weekly calendar of themed hourly slots repeating every 8 hours", () => {
        const windowsAt = (h: number) =>
            calendar.flatMap((schedule) => scheduledWindows(pack, schedule, hours(h), hours(h)));

        // Monday 09:30 is slot 1 of the 8-hour cycle; Tuesday 17:30 is too, with Tuesday's theme.
        expect(windowsAt(9.5)).toEqual([
            {
                id: `mon:${hours(9).toISOString()}`,
                templateId: "gathering",
                startsAt: hours(9),
                endsAt: hours(10),
                createdAt: monday,
                worldIds: null,
            },
        ]);
        expect(windowsAt(24 + 17.5).map((w) => w.templateId)).toEqual(["research"]);
        expect(windowsAt(24 + 2.5).map((w) => w.templateId)).toEqual(["training"]);
        // Wednesday has no schedule here; next Monday repeats.
        expect(windowsAt(48 + 1)).toEqual([]);
        expect(windowsAt(168 + 6.5).map((w) => w.templateId)).toEqual(["research"]);
    });

    it("computes windows ending after `from` and starting by `to`, soonest first", () => {
        const [mon] = calendar;
        const windows = scheduledWindows(pack, mon, hours(1), hours(3));
        expect(windows.map((w) => w.startsAt)).toEqual([hours(1), hours(2), hours(3)]);
        expect(scheduledWindows(pack, mon, hours(-10), hours(-1))).toEqual([]);
    });

    it("stops at untilAt and uses the slot's duration when it has one", () => {
        const schedule = createSchedule(
            pack,
            "s",
            {
                templateId: "gathering",
                anchorAt: monday,
                periodSeconds: 8 * HOUR,
                slots: [{ offsetSeconds: 0 }, { offsetSeconds: HOUR, durationSeconds: 60 }],
                untilAt: hours(16),
            },
            monday
        );
        const windows = scheduledWindows(pack, schedule, monday, hours(100));
        expect(windows.map((w) => [w.startsAt, w.endsAt])).toEqual([
            [hours(0), hours(1)],
            [hours(1), new Date(hours(1).getTime() + 60_000)],
            [hours(8), hours(9)],
            [hours(9), new Date(hours(9).getTime() + 60_000)],
        ]);
    });

    it("finds a window by id, and nothing for an id no slot makes", () => {
        const [mon] = calendar;
        expect(findScheduledWindow(pack, mon, `mon:${hours(9).toISOString()}`)).toMatchObject({
            templateId: "gathering",
            endsAt: hours(10),
        });
        expect(findScheduledWindow(pack, mon, `mon:${hours(9.5).toISOString()}`)).toBeNull();
        expect(findScheduledWindow(pack, mon, `mon:${hours(-24).toISOString()}`)).toBeNull();
        expect(findScheduledWindow(pack, mon, `mon:nonsense`)).toBeNull();
        expect(findScheduledWindow(pack, mon, `tue:${hours(9).toISOString()}`)).toBeNull();
    });

    it("rejects bad schedules", () => {
        const request: ScheduleRequest = {
            templateId: "gathering",
            anchorAt: monday,
            periodSeconds: HOUR,
            slots: [{ offsetSeconds: 0 }],
        };
        const create = (changes: Partial<ScheduleRequest>) => () =>
            createSchedule(pack, "s", { ...request, ...changes }, monday);

        expect(create({ templateId: "nope" })).toThrow('unknown event template "nope"');
        expect(create({ slots: [{ offsetSeconds: 0, templateId: "nope" }] })).toThrow(
            'unknown event template "nope"'
        );
        expect(create({ anchorAt: hours(-1) })).toThrow("can't start in the past");
        expect(create({ slots: [] })).toThrow("at least one slot");
        expect(create({ slots: [{ offsetSeconds: HOUR }] })).toThrow("within the period");
        expect(create({ slots: [{ offsetSeconds: 0 }, { offsetSeconds: 0 }] })).toThrow(
            "offsets must differ"
        );
        expect(create({ periodSeconds: 0 })).toThrow("periodSeconds must be");
        expect(create({ untilAt: monday })).toThrow("must end after it starts");
    });

    it("stop ends a schedule now, keeping windows that already started", () => {
        const [mon] = calendar;
        const stopped: EventSchedule = stopSchedule(mon, hours(9.5));
        expect(stopped.untilAt).toEqual(hours(9.5));
        expect(
            scheduledWindows(pack, stopped, hours(9), hours(100)).map((w) => w.startsAt)
        ).toEqual([hours(9)]);
        expect(stopSchedule(stopped, hours(20)).untilAt).toEqual(hours(9.5));
    });
});

describe("the end of the year 9999", () => {
    const [plain] = pack.events;
    const last = new Date("9999-12-31T23:59:59.999Z");
    const slots = [{ offsetSeconds: 0 }];

    it("caps the end of a schedule's window, and makes none that starts later", () => {
        const anchorAt = new Date("9999-12-31T22:30:00Z");
        const schedule = createSchedule(
            pack,
            "s",
            { templateId: plain.id, anchorAt, periodSeconds: HOUR, slots },
            monday
        );
        const until = new Date(last.getTime() + 5 * HOUR * 1000);

        expect(
            scheduledWindows(pack, schedule, anchorAt, until).map(({ endsAt }) => endsAt)
        ).toEqual([new Date("9999-12-31T23:30:00Z"), last]);
        expect(findScheduledWindow(pack, schedule, "s:+010000-01-01T00:30:00.000Z")).toBeNull();
    });

    it("caps a claim period and prizes of any length, which change no window", () => {
        const long = { ...plain, claimSeconds: Number.MAX_SAFE_INTEGER, prizeExpiresDays: 3e6 };
        const patched = { ...pack, events: [long] };
        const schedule = createSchedule(
            pack,
            "s",
            { templateId: plain.id, anchorAt: monday, periodSeconds: 2 * HOUR, slots },
            monday
        );
        const windows = scheduledWindows(patched, schedule, monday, hours(24));

        expect(windows).toEqual(scheduledWindows(pack, schedule, monday, hours(24)));
        expect(claimEndsAt(long, windows[0])).toEqual(last);
        expect(frozenClaimEndsAt(long, windows[0])).toEqual(last);
    });
});

describe("scheduled windows at settle", () => {
    it("score facts from the schedules passed in, in the slot then", () => {
        const base = {
            ...foundBase(pack, { id: "a", accountId: "a", homeWorldId: "world" }, monday),
            position: { x: 6, y: 4 },
            buildQueue: [
                {
                    id: "job",
                    startedAt: monday,
                    endsAt: hours(2.5),
                    buildingId: "storehouse",
                    slot: 0,
                    targetLevel: 1,
                },
            ],
        };
        const settled = settle(pack, base, hours(3), { schedules: calendar });

        // Monday 02:00-03:00 is a building slot.
        const scored = settled.events.filter((progress) => progress.points > 0);
        expect(scored.map((progress) => [progress.window.id, progress.points])).toEqual([
            [`mon:${hours(2).toISOString()}`, 1],
        ]);
        // Windows already on the base (loaded with its progress) are not added twice.
        const again = settle(pack, settled, hours(3.5), { schedules: calendar });
        expect(again.events.filter((p) => p.window.id === `mon:${hours(2).toISOString()}`)).toEqual(
            [expect.objectContaining({ points: 1 })]
        );
    });

    it("are the base's only when they are for its home world", () => {
        const forWorlds = (id: string, worldIds: Array<string> | null) =>
            createSchedule(
                pack,
                id,
                {
                    templateId: "gathering",
                    anchorAt: monday,
                    periodSeconds: 24 * HOUR,
                    slots: [{ offsetSeconds: 0 }],
                    worldIds,
                },
                monday
            );
        const schedules = [
            forWorlds("every", null),
            forWorlds("own", ["other", "world"]),
            forWorlds("others", ["other"]),
        ];
        const base = foundBase(pack, { id: "a", accountId: "a", homeWorldId: "world" }, monday);

        const { events } = settle(pack, base, hours(0.5), { schedules });

        expect(events.map(({ window }) => window)).toMatchObject([
            { id: scheduledWindowId("every", monday), worldIds: null },
            { id: scheduledWindowId("own", monday), worldIds: ["other", "world"] },
        ]);
        for (const worldIds of [[], ["one", "one"]]) {
            expect(() => forWorlds("s", worldIds)).toThrow("worldIds must be distinct");
        }
    });

    it("give a window the times it was saved with, whatever the pack says now", () => {
        const base = foundBase(pack, { id: "a", accountId: "a", homeWorldId: "world" }, monday);
        const id = `mon:${hours(2).toISOString()}`;
        const computed = settle(pack, base, hours(2.5), { schedules: calendar }).events.find(
            ({ window }) => window.id === id
        )!.window;
        const saved = { ...computed, endsAt: hours(4) };
        const savedWindows = new Map([[id, saved]]);
        const endOf = (settled: Base) =>
            settled.events.find(({ window }) => window.id === id)?.window.endsAt;

        const settled = settle(pack, base, hours(2.5), { schedules: calendar, savedWindows });
        expect(endOf(settled)).toEqual(hours(4));
        // Also for a window the base already has.
        const known = settle(pack, base, hours(2.5), { schedules: calendar });
        expect(endOf(settle(pack, known, hours(2.75), { savedWindows }))).toEqual(hours(4));
        // One that had ended by the last settle isn't opened again by a longer template.
        const past = { ...base, resourcesAt: hours(2.5) };
        const ended = new Map([[id, { ...computed, endsAt: hours(2.25) }]]);
        expect(
            endOf(settle(pack, past, hours(2.75), { schedules: calendar, savedWindows: ended }))
        ).toBeUndefined();
    });
});
