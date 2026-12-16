import { describe, expect, it } from "vitest";

import {
    claimQuestStep,
    claimSignIn,
    claimVipDaily,
    foundBase,
    gameDaysBetween,
    gamePeriodAt,
    hasClaimedVipDaily,
    parseContentPack,
    questStatuses,
    signInStatus,
    type Base,
    type GamePeriodKind,
    type TimeSettings,
} from "../src/index.js";

const settings = (
    dayStartsAtHourUtc: number,
    weekStartsOn: TimeSettings["weekStartsOn"] = "monday"
): TimeSettings => ({ dayStartsAtHourUtc, weekStartsOn });
const justBefore = (date: Date) => new Date(date.getTime() - 1);

describe("the game day, week and month", () => {
    // Each row has three starts in a row. 1 January 2026 is a Thursday.
    it.each<[string, GamePeriodKind, TimeSettings, [string, string, string]]>([
        [
            "a day at hour 0",
            "daily",
            settings(0),
            ["2026-01-01T00", "2026-01-02T00", "2026-01-03T00"],
        ],
        [
            "a day at hour 4",
            "daily",
            settings(4),
            ["2026-01-01T04", "2026-01-02T04", "2026-01-03T04"],
        ],
        [
            "a day at hour 23",
            "daily",
            settings(23),
            ["2026-01-01T23", "2026-01-02T23", "2026-01-03T23"],
        ],
        [
            "a week at hour 0",
            "weekly",
            settings(0),
            ["2026-01-05T00", "2026-01-12T00", "2026-01-19T00"],
        ],
        [
            "a week at hour 4",
            "weekly",
            settings(4),
            ["2026-01-05T04", "2026-01-12T04", "2026-01-19T04"],
        ],
        [
            "a week from Sunday at hour 0",
            "weekly",
            settings(0, "sunday"),
            ["2026-01-04T00", "2026-01-11T00", "2026-01-18T00"],
        ],
        [
            "a week from Sunday at hour 4",
            "weekly",
            settings(4, "sunday"),
            ["2026-01-04T04", "2026-01-11T04", "2026-01-18T04"],
        ],
        [
            "a month at hour 0",
            "monthly",
            settings(0),
            ["2026-03-01T00", "2026-04-01T00", "2026-05-01T00"],
        ],
        [
            "a month at hour 4",
            "monthly",
            settings(4),
            ["2026-03-01T04", "2026-04-01T04", "2026-05-01T04"],
        ],
        ["a leap day", "daily", settings(4), ["2028-02-28T04", "2028-02-29T04", "2028-03-01T04"]],
        [
            "the day after a leap day",
            "daily",
            settings(0),
            ["2028-02-29T00", "2028-03-01T00", "2028-03-02T00"],
        ],
        [
            "a week with a leap day",
            "weekly",
            settings(4),
            ["2028-02-21T04", "2028-02-28T04", "2028-03-06T04"],
        ],
        [
            "a month with a leap day",
            "monthly",
            settings(4),
            ["2028-02-01T04", "2028-03-01T04", "2028-04-01T04"],
        ],
        [
            "a February without one",
            "monthly",
            settings(0),
            ["2026-02-01T00", "2026-03-01T00", "2026-04-01T00"],
        ],
        [
            "a day in a new year",
            "daily",
            settings(4),
            ["2026-12-31T04", "2027-01-01T04", "2027-01-02T04"],
        ],
        [
            "a week across two years",
            "weekly",
            settings(4),
            ["2026-12-21T04", "2026-12-28T04", "2027-01-04T04"],
        ],
        [
            "a month in a new year",
            "monthly",
            settings(4),
            ["2026-12-01T04", "2027-01-01T04", "2027-02-01T04"],
        ],
    ])("starts %s at that moment and not before", (_, kind, time, starts) => {
        const [previous, start, next] = starts.map((hour) => new Date(`${hour}:00:00Z`));

        const before = { startsAt: previous, endsAt: start };
        expect(gamePeriodAt(kind, time, previous)).toEqual(before);
        expect(gamePeriodAt(kind, time, justBefore(start))).toEqual(before);

        const after = { startsAt: start, endsAt: next };
        expect(gamePeriodAt(kind, time, start)).toEqual(after);
        expect(gamePeriodAt(kind, time, justBefore(next))).toEqual(after);
    });

    it("counts the days between two moments by their game days", () => {
        const [from, sameDay, nextDay] = [
            new Date("2028-02-28T04:00:00Z"),
            new Date("2028-02-29T03:59:59.999Z"),
            new Date("2028-02-29T04:00:00Z"),
        ];

        expect(gameDaysBetween(settings(4), from, sameDay)).toBe(0);
        expect(gameDaysBetween(settings(4), sameDay, nextDay)).toBe(1);
        expect(gameDaysBetween(settings(4), from, new Date("2028-03-01T04:00:00Z"))).toBe(2);
        expect(gameDaysBetween(settings(4), nextDay, from)).toBe(-1);
    });
});

const reward = { resources: { food: 1 } };
const files = {
    resources: [{ id: "food", defaultStorage: 100 }],
    buildings: [{ id: "hall", levels: [{ buildSeconds: 1 }] }],
    vip: { levels: [{ points: 0, dailyReward: reward }] },
    signIn: { days: [{ reward }] },
    quests: {
        quests: [
            {
                id: "sign-in-today",
                reset: "daily",
                steps: [{ count: { on: "signIn.claimed", points: 1 }, target: 1, reward }],
            },
        ],
    },
};

describe("what resets daily", () => {
    const start = new Date("2026-01-31T10:00:00Z");

    it.each([
        [0, "2026-02-01T00:00:00Z"],
        [4, "2026-02-01T04:00:00Z"],
    ])("quests, sign-in and VIP start a new day together at hour %d", (hour, newDay) => {
        const pack = parseContentPack({ ...files, time: { dayStartsAtHourUtc: hour } });
        const founded = foundBase(
            pack,
            { id: "base", accountId: "account", homeWorldId: "world" },
            start
        );
        const signedIn = claimSignIn(pack, founded, start).base;
        const quest = claimQuestStep(pack, signedIn, "sign-in-today", 0, start).base;
        const base = claimVipDaily(pack, quest, start);

        const claimedAt = (now: Date) => ({
            quest: questStatuses(pack, base, now)[0].steps[0].claimed,
            signIn: signInStatus(pack, base.signIn, now).claimedToday,
            vip: hasClaimedVipDaily(pack, base, now),
        });
        const atReset = new Date(newDay);
        expect(claimedAt(justBefore(atReset))).toEqual({ quest: true, signIn: true, vip: true });
        expect(claimedAt(atReset)).toEqual({ quest: false, signIn: false, vip: false });
    });

    it("leaves quest progress alone that was saved for other periods", () => {
        const pack = parseContentPack(files);
        const saved = {
            questId: "sign-in-today",
            periodStart: new Date("2026-01-31T01:30:00Z"),
            periodEnd: new Date("2026-02-01T01:30:00Z"),
            points: { 0: 1 },
            claimedSteps: [0],
            stepCredits: {},
            completedAt: start,
        };
        const base: Base = {
            ...foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, start),
            questProgress: [saved],
        };
        expect(questStatuses(pack, base, start)[0].steps[0]).toMatchObject({
            points: 0,
            claimed: false,
        });

        const signedIn = claimSignIn(pack, base, start).base;
        expect(signedIn.questProgress).toHaveLength(2);
        expect(signedIn.questProgress[0]).toEqual(saved);
    });
});
