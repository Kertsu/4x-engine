import { describe, expect, it } from "vitest";

import {
    applyRetiredTimes,
    nextRetiredTimes,
    parseContentPack,
    retiredKeys,
} from "../src/index.js";

const event = (id: string, extra: object = {}) => ({
    id,
    durationSeconds: 60,
    rules: [{ on: "base.scouted", points: 1 }],
    ...extra,
});
const files = (extra: object = {}) => ({
    resources: [
        { id: "food", defaultStorage: 100 },
        { id: "old", defaultStorage: 100, retired: true },
    ],
    buildings: [],
    commanders: [
        { id: "warden", slots: ["leader"], retired: true },
        { id: "beetle", slots: ["companion"] },
    ],
    events: [event("rush", { retired: true, ...extra }), event("steady")],
    quests: {
        quests: [
            {
                id: "daily",
                reset: "daily",
                steps: [
                    {
                        count: { on: "base.scouted", points: 1 },
                        target: 1,
                        reward: { resources: { food: 1 } },
                    },
                ],
                retired: true,
            },
        ],
    },
});

const t1 = new Date("2026-01-01T00:00:00Z");
const t2 = new Date("2026-02-01T00:00:00Z");

describe("retirement times", () => {
    it("keep the active pack's times, start new ones, and drop the live ones", () => {
        expect(
            nextRetiredTimes(
                ["events.rush", "quests.daily"],
                { "events.rush": t1, "roles.gone": t1 },
                t2
            )
        ).toEqual({ "events.rush": t1, "quests.daily": t2 });
    });

    it("go onto the pack's retired quests and templates", () => {
        const pack = parseContentPack(files());
        expect(retiredKeys(pack)).toEqual([
            "resources.old",
            "quests.daily",
            "events.rush",
            "commanders.warden",
        ]);

        applyRetiredTimes(pack, { "events.rush": t1, "quests.daily": t2 });
        expect(pack.events.map(({ retiredAt }) => retiredAt)).toEqual([t1, undefined]);
        expect(pack.quests.quests[0].retiredAt).toEqual(t2);
    });

    it("can't be written by a pack", () => {
        expect(() => parseContentPack(files({ retiredAt: "2026-01-01T00:00:00Z" }))).toThrow(
            /retiredAt is set by the server/
        );
    });
});
