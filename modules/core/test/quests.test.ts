import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import {
    claimQuestStep,
    emptyProgress,
    eventStatus,
    foundBase,
    parseContentPack,
    questStatuses,
    recordFact,
    settle,
    type Base,
    type ContentPack,
} from "../src/index.js";

const directory = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string): unknown => JSON.parse(readFileSync(new URL(file, directory), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    items: load("items.json"),
};
const packWith = (quests: Array<object>, time?: object) =>
    parseContentPack({ ...files, time, quests: { quests } });
const reward = { items: { "crate-alpha": 1 } };
const at = (time: string) => new Date(`2026-01-${time}Z`);
const start = at("01T00:00:00");
const found = (pack: ContentPack, now = start) =>
    foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now);
const status = (pack: ContentPack, base: Base, questId: string, now: Date) =>
    questStatuses(pack, base, now).find((quest) => quest.questId === questId)!;

it("scores the same filtered training facts as events and pays each reached step once", () => {
    const count = {
        on: "unit.trained",
        where: { unitId: "unit-a" },
        points: { per: "count", each: 2, points: 1 },
    };
    const pack = packWith([
        {
            id: "train",
            reset: "daily",
            steps: [
                { count, target: 1, reward },
                { count, target: 3, reward },
            ],
        },
    ]);
    const endsAt = at("01T00:02:00");
    const base = {
        ...found(pack),
        trainingQueue: [
            { id: "b", unitId: "unit-b", count: 10, startedAt: start, endsAt },
            { id: "a", unitId: "unit-a", count: 3, startedAt: start, endsAt },
        ],
    };
    expect(() => claimQuestStep(pack, base, "train", 0, start)).toThrow(
        expect.objectContaining({ code: "STEP_NOT_REACHED" })
    );
    const settled = settle(pack, base, endsAt);
    expect(status(pack, settled, "train", endsAt).steps).toMatchObject([
        { points: 1, reached: true, claimed: false },
        { points: 1, reached: false, claimed: false },
    ]);
    const claimed = claimQuestStep(pack, settled, "train", 0, endsAt);
    expect(claimed.items).toEqual({ "crate-alpha": 1 });
    expect(claimed.base.items).toEqual(claimed.items);
    expect(claimed.base.questProgress[0].stepCredits[0]).toEqual({
        target: 1,
        resources: {},
        debtPaid: {},
        items: { "crate-alpha": 1 },
    });
    expect(() => claimQuestStep(pack, claimed.base, "train", 0, endsAt)).toThrow(
        expect.objectContaining({ code: "ALREADY_CLAIMED" })
    );
});

it("unlocks after the last claim, checks reach goals live, and scores the claim's activity", () => {
    const storehouse = { buildingId: "storehouse", level: 1 };
    const pack = packWith([
        {
            id: "start",
            reset: "none",
            steps: [
                { reach: [storehouse], reward, activity: 2 },
                { reach: [{ buildingId: "alpha-producer", level: 1 }], reward, activity: 3 },
            ],
        },
        {
            id: "follow",
            after: "start",
            reset: "none",
            steps: [
                { count: { on: "attack.won", points: 1 }, target: 1, reward },
                { reach: [storehouse], reward },
                {
                    count: { on: "quest.claimed", where: { questId: "start", step: 0 }, points: 1 },
                    target: 1,
                    reward,
                },
            ],
        },
        {
            id: "chest",
            reset: "daily",
            steps: [
                {
                    count: { on: "quest.claimed", points: { per: "activity", points: 1 } },
                    target: 5,
                    reward,
                },
            ],
        },
    ]);
    const endsAt = at("01T00:02:00");
    const later = at("01T00:03:00");
    const ready = settle(
        pack,
        {
            ...found(pack),
            buildQueue: [
                {
                    id: "job",
                    buildingId: "storehouse",
                    slot: 0,
                    targetLevel: 1,
                    startedAt: start,
                    endsAt,
                },
            ],
        },
        endsAt
    );
    const won = (base: Base, occurredAt: Date) =>
        recordFact(pack, base, {
            kind: "attack.won",
            occurredAt,
            allianceId: null,
            worldId: "world",
            attributes: {},
        });

    expect(() => claimQuestStep(pack, ready, "follow", 1, endsAt)).toThrow(
        expect.objectContaining({ code: "QUEST_LOCKED" })
    );
    const partial = claimQuestStep(pack, won(ready, endsAt), "start", 1, endsAt).base;
    expect(status(pack, partial, "follow", endsAt).locked).toBe(true);
    expect(status(pack, partial, "chest", endsAt).steps[0]).toMatchObject({
        points: 3,
        reached: false,
    });

    const unlocked = claimQuestStep(pack, settle(pack, partial, later), "start", 0, later).base;
    const lateFact = won(unlocked, endsAt);
    expect(status(pack, lateFact, "follow", later)).toMatchObject({
        locked: false,
        steps: [{ points: 0, reached: false }, { reached: true }, { points: 1, reached: true }],
    });
    expect(status(pack, unlocked, "chest", later).steps[0]).toMatchObject({
        points: 5,
        reached: true,
    });
    expect(status(pack, won(unlocked, later), "follow", later).steps[0]).toMatchObject({
        points: 1,
        reached: true,
    });
});

it("delivers only the unclaimed steps scored before a daily reset", () => {
    const count = { on: "unit.trained", points: 1 };
    const pack = packWith([
        {
            id: "train",
            reset: "daily",
            steps: [
                { count, target: 1, reward, activity: 2 },
                { count, target: 2, reward, activity: 5 },
                { count, target: 3, reward },
            ],
        },
        {
            id: "activity",
            reset: "none",
            steps: [
                {
                    count: { on: "quest.claimed", points: { per: "activity", points: 1 } },
                    target: 7,
                    reward,
                },
            ],
        },
    ]);
    const first = at("01T23:59:50");
    const boundary = at("02T00:00:00");
    const now = at("02T00:01:00");
    const base = {
        ...found(pack),
        trainingQueue: [first, at("01T23:59:59"), boundary].map((endsAt, index) => ({
            id: `job-${index}`,
            unitId: "unit-a",
            count: 1,
            startedAt: start,
            endsAt,
        })),
    };

    const claimed = claimQuestStep(pack, settle(pack, base, first), "train", 0, first).base;
    const settled = settle(pack, claimed, now);
    expect(settled.items).toEqual({ "crate-alpha": 2 });
    expect(settled.reports).toMatchObject([
        {
            type: "quest.rewarded",
            at: boundary,
            payload: {
                questId: "train",
                periodStart: start.toISOString(),
                steps: [1],
                reward,
            },
        },
    ]);
    expect(status(pack, settled, "train", now)).toMatchObject({
        periodStart: boundary,
        resetsAt: at("03T00:00:00"),
        steps: [
            { points: 1, reached: true, claimed: false },
            { points: 1, reached: false, claimed: false },
            { points: 1, reached: false, claimed: false },
        ],
    });
    expect(status(pack, settled, "activity", now).steps[0]).toMatchObject({ points: 2 });
    expect(settle(pack, settled, now)).toEqual(settled);
});

it("scores a manual quest claim in a timed event through the same fact", () => {
    const pack = parseContentPack({
        ...files,
        quests: {
            quests: [
                {
                    id: "production",
                    reset: "none",
                    steps: [
                        {
                            reach: [{ buildingId: "alpha-producer", level: 1 }],
                            reward,
                            activity: 8,
                        },
                    ],
                },
            ],
        },
        events: [
            {
                id: "activity",
                durationSeconds: 300,
                rules: [
                    {
                        on: "quest.claimed",
                        where: { questId: "production", step: 0 },
                        points: { per: "activity", each: 2, points: 3 },
                    },
                ],
            },
        ],
    });
    const window = {
        id: "window",
        templateId: "activity",
        startsAt: start,
        endsAt: at("01T00:05:00"),
        createdAt: start,
    };
    const base = { ...found(pack), events: [emptyProgress(window)] };
    const claimed = claimQuestStep(pack, base, "production", 0, start).base;

    expect(eventStatus(pack, claimed, window, start).points).toBe(12);
});

it("uses the configured weekly boundary and live levels just before it", () => {
    const reach = [{ buildingId: "storehouse", level: 1 }];
    const pack = packWith(
        [
            { id: "weekly", reset: "weekly", steps: [{ reach, reward }] },
            { id: "permanent", reset: "none", steps: [{ reach, reward }] },
        ],
        { dayStartsAtHourUtc: 1, weekStartsOn: "sunday" }
    );
    const foundedAt = at("03T23:00:00");
    const first = at("04T01:00:00");
    const second = at("11T01:00:00");
    const third = at("18T01:00:00");
    const base = {
        ...found(pack, foundedAt),
        buildQueue: [
            {
                id: "job",
                buildingId: "storehouse",
                slot: 0,
                targetLevel: 1,
                startedAt: foundedAt,
                endsAt: first,
            },
        ],
    };

    const settled = settle(pack, base, first);
    expect(settled.reports).toEqual([]);
    expect(status(pack, settled, "weekly", first)).toMatchObject({
        periodStart: first,
        resetsAt: second,
        steps: [{ reached: true }],
    });
    const claimed = claimQuestStep(pack, settled, "permanent", 0, first).base;
    const caughtUp = settle(pack, claimed, third);
    expect(caughtUp.items).toEqual({ "crate-alpha": 3 });
    expect(caughtUp.reports.map((report) => report.at)).toEqual([second, third]);
    expect(status(pack, caughtUp, "permanent", third)).toMatchObject({
        periodStart: null,
        resetsAt: null,
        steps: [{ claimed: true }],
    });
});

it("keeps a weekly quest unlocked across resets after its permanent predecessor is claimed", () => {
    const pack = packWith([
        {
            id: "permanent",
            reset: "none",
            steps: [{ reach: [{ buildingId: "alpha-producer", level: 1 }], reward }],
        },
        {
            id: "weekly",
            reset: "weekly",
            after: "permanent",
            requires: [{ buildingId: "storehouse", level: 1 }],
            steps: [{ count: { on: "unit.trained", points: 1 }, target: 1, reward }],
        },
    ]);
    const buildEnd = at("01T01:00:00");
    const trainEnds = [at("01T00:30:00"), at("01T02:00:00")];
    const base = {
        ...found(pack),
        buildQueue: [
            {
                id: "job",
                buildingId: "storehouse",
                slot: 0,
                targetLevel: 1,
                startedAt: start,
                endsAt: buildEnd,
            },
        ],
        trainingQueue: trainEnds.map((endsAt, index) => ({
            id: `job-${index}`,
            unitId: "unit-a",
            count: 1,
            startedAt: start,
            endsAt,
        })),
    };
    const unlocked = claimQuestStep(pack, base, "permanent", 0, start).base;
    const beforeReset = at("04T23:59:59");
    const nextWeek = at("05T00:00:00");
    const settled = settle(pack, unlocked, beforeReset);
    expect(status(pack, settled, "weekly", beforeReset)).toMatchObject({
        locked: false,
        unmet: [],
        steps: [{ points: 1, reached: true, claimed: false }],
    });
    const reset = settle(pack, settled, nextWeek);
    expect(status(pack, reset, "weekly", nextWeek)).toMatchObject({
        locked: false,
        periodStart: nextWeek,
        steps: [{ points: 0, reached: false, claimed: false }],
    });
    expect(reset.reports).toContainEqual(
        expect.objectContaining({
            type: "quest.rewarded",
            at: nextWeek,
            payload: expect.objectContaining({ questId: "weekly", steps: [0] }),
        })
    );
});
