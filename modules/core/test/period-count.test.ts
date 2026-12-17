import { describe, expect, it } from "vitest";

import { countOnceMore, periodCountAt, type PeriodCount } from "../src/index.js";

// A day starts at 04:00 UTC and a week on Sunday; 1 April 2026 is a Wednesday.
const time = { dayStartsAtHourUtc: 4, weekStartsOn: "sunday" as const };
const at = (iso: string) => new Date(iso);
const april = { startsAt: at("2026-04-01T04:00:00Z"), endsAt: at("2026-05-01T04:00:00Z") };

describe("periodCountAt", () => {
    it("is 0 in the current period when nothing was counted", () => {
        expect(periodCountAt(time, "monthly", undefined, at("2026-04-01T04:00:00Z"))).toEqual({
            period: april,
            count: 0,
        });
        expect(
            periodCountAt(time, "monthly", undefined, at("2026-04-01T03:59:59.999Z")).period
        ).toEqual({ startsAt: at("2026-03-01T04:00:00Z"), endsAt: april.startsAt });
    });

    it("keeps a count made in this period, or in the next one by a clock that is ahead", () => {
        const counted: PeriodCount = { since: april.startsAt, count: 3, lastAt: april.startsAt };

        expect(periodCountAt(time, "monthly", counted, at("2026-04-30T12:00:00Z"))).toEqual({
            period: april,
            count: 3,
        });
        expect(periodCountAt(time, "monthly", counted, at("2026-04-01T03:59:59.990Z"))).toEqual({
            period: april,
            count: 3,
        });
        expect(periodCountAt(time, "monthly", counted, at("2026-05-01T04:00:00Z")).count).toBe(0);
    });

    it("knows only the last time of a count that began before this period", () => {
        const counted: PeriodCount = {
            since: at("2026-03-29T04:00:00Z"),
            count: 3,
            lastAt: at("2026-04-01T04:00:00Z"),
        };

        expect(periodCountAt(time, "monthly", counted, at("2026-04-02T00:00:00Z")).count).toBe(1);
        expect(periodCountAt(time, "weekly", counted, at("2026-04-02T00:00:00Z")).count).toBe(3);
        expect(periodCountAt(time, "daily", counted, at("2026-04-02T04:00:00Z")).count).toBe(0);
    });
});

describe("countOnceMore", () => {
    it("starts a new count at the start of the period, and goes on with one in it", () => {
        const first = countOnceMore(time, "daily", undefined, at("2026-04-01T12:00:00Z"));
        expect(first).toEqual({
            since: april.startsAt,
            count: 1,
            lastAt: at("2026-04-01T12:00:00Z"),
        });
        expect(countOnceMore(time, "daily", first, at("2026-04-02T03:59:59.999Z")).count).toBe(2);
        expect(countOnceMore(time, "daily", first, at("2026-04-02T04:00:00Z"))).toEqual({
            since: at("2026-04-02T04:00:00Z"),
            count: 1,
            lastAt: at("2026-04-02T04:00:00Z"),
        });
    });

    it("counts for good without a kind, from the first time on", () => {
        const first = countOnceMore(time, undefined, undefined, at("2026-04-01T12:00:00Z"));
        const second = countOnceMore(time, undefined, first, at("2026-06-01T12:00:00Z"));

        expect(second).toEqual({
            since: at("2026-04-01T12:00:00Z"),
            count: 2,
            lastAt: at("2026-06-01T12:00:00Z"),
        });
    });

    it("never moves the count's times back for a clock that is behind", () => {
        const ahead = countOnceMore(time, "daily", undefined, at("2026-04-01T04:00:00.005Z"));
        const behind = at("2026-04-01T03:59:59.995Z");

        expect(countOnceMore(time, "daily", ahead, behind)).toEqual({
            since: april.startsAt,
            count: 2,
            lastAt: at("2026-04-01T04:00:00.005Z"),
        });
        expect(countOnceMore(time, undefined, ahead, behind)).toEqual({
            since: behind,
            count: 2,
            lastAt: at("2026-04-01T04:00:00.005Z"),
        });
    });
});
