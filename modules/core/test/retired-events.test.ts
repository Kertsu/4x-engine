import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    applyRetiredTimes,
    claimEventTier,
    createSchedule,
    definitionOf,
    emptyProgress,
    eventStatus,
    foundBase,
    parseContentPack,
    scheduleWindow,
    settle,
    windowRuns,
    type Base,
    type ContentPack,
    type EventWindow,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));

const HOUR = 3600;
const template = (id: string) => ({
    id,
    durationSeconds: HOUR,
    claimSeconds: HOUR,
    rules: [{ on: "unit.trained", points: { per: "count", points: 1 } }],
    tiers: [{ points: 3, reward: { resources: { beta: 7 } } }],
});
const packWith = (retire: boolean): ContentPack =>
    parseContentPack({
        resources: load("resources.json"),
        buildings: load("buildings.json"),
        units: load("units.json"),
        items: load("items.json"),
        events: [template("steady"), { ...template("rush"), ...(retire && { retired: true }) }],
    });
const t0 = new Date("2026-01-05T00:00:00Z");
const minutes = (m: number) => new Date(t0.getTime() + m * 60_000);

const before = packWith(false);
/** The patch that retires `rush` went live 40 minutes into its first window. */
const after = packWith(true);
applyRetiredTimes(after, { "events.rush": minutes(40) });

/** One window of `rush` an hour, the first from t0. */
const hourly = createSchedule(
    before,
    "hourly",
    { templateId: "rush", anchorAt: t0, periodSeconds: HOUR, slots: [{ offsetSeconds: 0 }] },
    t0
);
const schedules = [hourly];
const first = `hourly:${t0.toISOString()}`;
const second = `hourly:${minutes(60).toISOString()}`;

const found = (id: string): Base =>
    foundBase(before, { id, accountId: id, homeWorldId: "world" }, t0);
const trains = (base: Base, count: number, endsAt: Date): Base => ({
    ...base,
    trainingQueue: [
        ...base.trainingQueue,
        { id: `t${endsAt.getTime()}`, unitId: "unit-a", count, startedAt: t0, endsAt },
    ],
});
const pointsIn = (base: Base) =>
    Object.fromEntries(base.events.map((progress) => [progress.window.id, progress.points]));

describe("a retired event template", () => {
    // Two units trained in the first window before the patch.
    const earned = settle(before, trains(found("early"), 2, minutes(20)), minutes(30), {
        schedules,
    });
    const firstWindow: EventWindow = earned.events[0].window;
    const window = (id: string, templateId: string) => ({ ...firstWindow, id, templateId });

    it("starts no windows for operators", () => {
        const request = { templateId: "rush", startsAt: minutes(60) };
        expect(() => scheduleWindow(after, "w", request, t0)).toThrow(
            expect.objectContaining({ code: "RETIRED" })
        );
        const schedule = { anchorAt: t0, periodSeconds: HOUR, slots: [{ offsetSeconds: 0 }] };
        expect(() => createSchedule(after, "s", { ...schedule, templateId: "rush" }, t0)).toThrow(
            expect.objectContaining({ code: "RETIRED" })
        );
        const selective = {
            ...schedule,
            templateId: "steady",
            slots: [{ offsetSeconds: 0, options: ["steady", "rush"] }],
        };
        expect(() => createSchedule(after, "s", selective, t0)).toThrow(
            expect.objectContaining({ code: "RETIRED" })
        );
        expect(scheduleWindow(after, "w", { ...request, templateId: "steady" }, t0).id).toBe("w");
    });

    it("lets the window running at the patch run on, and opens no later one", () => {
        expect(pointsIn(earned)).toEqual({ [first]: 2 });

        // One more unit in the first window, after the patch, and one in the second.
        const later = settle(
            after,
            trains(trains(earned, 1, minutes(45)), 5, minutes(80)),
            minutes(90),
            { schedules }
        );
        expect(pointsIn(later)).toEqual({ [first]: 3 });

        // A base that trained before the patch, but was read only after it, keeps those points,
        // and nobody had to have saved points in the window.
        const unsaved = settle(after, trains(found("unsaved"), 2, minutes(20)), minutes(90), {
            schedules,
        });
        expect(pointsIn(unsaved)).toEqual({ [first]: 2 });

        // A base that hadn't scored joins the first window, but no base gets the second.
        const late = settle(after, trains(found("late"), 4, minutes(50)), minutes(90), {
            schedules,
        });
        expect(pointsIn(late)).toEqual({ [first]: 4 });
        expect(
            pointsIn(
                settle(before, trains(found("live"), 4, minutes(80)), minutes(90), { schedules })
            )
        ).toEqual({ [first]: 0, [second]: 4 });

        const status = eventStatus(after, later, later.events[0].window, minutes(90));
        expect(status).toMatchObject({ retired: true, points: 3, tiers: [{ reached: true }] });
        const claim = claimEventTier(after, later, later.events[0].window, 0, minutes(90));
        expect(claim.resources).toEqual({ beta: 7 });
    });

    it("runs only the windows that started before it was retired, one-off or scheduled", () => {
        const startingAt = (id: string, templateId: string, startsAt: Date) => ({
            ...window(id, templateId),
            startsAt,
        });

        expect(windowRuns(after, window(first, "rush"))).toBe(true);
        expect(windowRuns(after, startingAt(second, "rush", minutes(60)))).toBe(false);
        expect(windowRuns(after, startingAt("one-off", "rush", minutes(39)))).toBe(true);
        expect(windowRuns(after, startingAt("one-off", "rush", minutes(40)))).toBe(false);
        expect(windowRuns(after, startingAt(second, "steady", minutes(60)))).toBe(true);
        expect(windowRuns(before, startingAt(second, "rush", minutes(60)))).toBe(true);
        // A pack that was never active has no times: nothing of a retired template runs.
        expect(windowRuns(packWith(true), window(first, "rush"))).toBe(false);
    });

    it("keeps the rules it froze, also when the patch that retires it changes them", () => {
        const rush = before.events.find(({ id }) => id === "rush")!;
        const changed = parseContentPack({
            resources: load("resources.json"),
            buildings: load("buildings.json"),
            units: load("units.json"),
            items: load("items.json"),
            events: [
                template("steady"),
                {
                    ...template("rush"),
                    rules: [{ on: "unit.trained", points: { per: "count", points: 10 } }],
                    retired: true,
                },
            ],
        });
        applyRetiredTimes(changed, { "events.rush": minutes(40) });
        const frozen = {
            ...firstWindow,
            snapshot: { definition: definitionOf(rush), saved: true },
        };

        const later = settle(changed, trains(earned, 1, minutes(45)), minutes(50), {
            schedules,
            savedWindows: new Map([[first, frozen]]),
        });
        expect(pointsIn(later)).toEqual({ [first]: 3 });
        expect(eventStatus(changed, later, later.events[0].window, minutes(50))).toMatchObject({
            retired: true,
            tiers: [{ points: 3, reached: true }],
        });
    });

    it("pays nothing for points an older server saved in a window that doesn't run", () => {
        const secondWindow = {
            ...firstWindow,
            id: second,
            startsAt: minutes(60),
            endsAt: minutes(120),
        };
        const old: Base = {
            ...found("old"),
            resourcesAt: minutes(90),
            events: [{ ...emptyProgress(secondWindow), points: 4, reachedAt: minutes(70) }],
        };

        expect(() => claimEventTier(after, old, secondWindow, 0, minutes(130))).toThrow(
            expect.objectContaining({ code: "UNKNOWN_EVENT" })
        );
        const settled = settle(after, old, minutes(200), { schedules });
        expect(settled.events.find((progress) => progress.window.id === second)).toMatchObject({
            points: 4,
            delivered: true,
            claims: [],
        });
        expect(settled.reports).toEqual([]);
        expect(settled.resources.beta).toBe(old.resources.beta);
    });
});
