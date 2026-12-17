import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    claimQuestStep,
    claimSignIn,
    claimVipDaily,
    foundBase,
    getProduct,
    grantReceipt,
    hasClaimedVipDaily,
    parseContentPack,
    questStatuses,
    recordFact,
    retractReceipt,
    settle,
    signInStatus,
    type Base,
    type ContentPack,
} from "../src/index.js";

// Two servers around the start of a game day: one 10 ms ahead, one 10 ms behind.
const SKEW_MS = 10;
const directory = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string): unknown => JSON.parse(readFileSync(new URL(file, directory), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    items: load("items.json"),
};
const reward = { items: { "crate-alpha": 1 } };
/** A Monday, so it starts a game week as well as a day. */
const newDay = new Date("2026-01-05T00:00:00Z");
const dayBefore = new Date("2026-01-04T12:00:00Z");
const minuteBefore = new Date("2026-01-04T23:59:00Z");
const nextDay = new Date("2026-01-06T00:00:00Z");
const ahead = new Date(newDay.getTime() + SKEW_MS);
const behind = new Date(newDay.getTime() - SKEW_MS);

const found = (pack: ContentPack): Base =>
    foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, dayBefore);
const code = (errorCode: string) => expect.objectContaining({ code: errorCode });

describe("sign-in", () => {
    const pack = parseContentPack({
        ...files,
        signIn: { days: [{ reward }, { reward }, { reward }, { reward }], graceDays: 1 },
    });
    const claimed = (base: Base, at: Date) => claimSignIn(pack, base, at).base;
    const signedIn = claimed(found(pack), dayBefore);

    it("counts a claim of the new day as today's on the server that is behind", () => {
        const first = claimed(signedIn, ahead);
        expect(first.signIn).toEqual({ streak: 2, lastClaimedAt: ahead });

        expect(signInStatus(pack, first.signIn, behind)).toMatchObject({
            streak: 2,
            claimedToday: true,
        });
        expect(() => claimSignIn(pack, first, behind)).toThrow(code("ALREADY_SIGNED_IN"));

        expect(claimSignIn(pack, first, nextDay)).toMatchObject({ streak: 3 });
    });

    it("pays the day that ends and the one that starts once each, the streak one at a time", () => {
        const first = claimed(found(pack), behind);
        const second = claimed(first, ahead);
        expect(second.signIn).toEqual({ streak: 2, lastClaimedAt: ahead });
        expect(() => claimSignIn(pack, second, behind)).toThrow(code("ALREADY_SIGNED_IN"));
        expect(() => claimSignIn(pack, second, ahead)).toThrow(code("ALREADY_SIGNED_IN"));

        expect(claimSignIn(pack, second, nextDay)).toMatchObject({ streak: 3 });
    });
});

describe("VIP daily", () => {
    const pack = parseContentPack({
        ...files,
        vip: { levels: [{ points: 0, dailyReward: reward }] },
    });

    it("counts a claim of the new day as today's on the server that is behind", () => {
        const first = claimVipDaily(pack, found(pack), ahead);

        expect(hasClaimedVipDaily(pack, first, behind)).toBe(true);
        expect(() => claimVipDaily(pack, first, behind)).toThrow(code("ALREADY_CLAIMED"));
        expect(claimVipDaily(pack, first, nextDay).items).toEqual({ "crate-alpha": 2 });
        expect(found(pack).items).toEqual({});
    });

    it("pays the day that ends and the one that starts once each", () => {
        const both = claimVipDaily(pack, claimVipDaily(pack, found(pack), behind), ahead);
        expect(both.items).toEqual({ "crate-alpha": 2 });
        expect(() => claimVipDaily(pack, both, behind)).toThrow(code("ALREADY_CLAIMED"));
    });
});

describe.each(["daily", "weekly"] as const)("a %s quest", (reset) => {
    const pack = parseContentPack({
        ...files,
        quests: {
            quests: [
                {
                    id: "reach",
                    reset,
                    steps: [{ reach: [{ buildingId: "storehouse", level: 1 }], reward }],
                },
                {
                    id: "count",
                    reset,
                    steps: [{ count: { on: "attack.won", points: 1 }, target: 1, reward }],
                },
            ],
        },
    });
    const periodEnd = reset === "daily" ? nextDay : new Date("2026-01-12T00:00:00Z");
    const won = (base: Base, occurredAt: Date) =>
        recordFact(pack, base, {
            kind: "attack.won",
            occurredAt,
            allianceId: null,
            worldId: "world",
            attributes: {},
        });
    /** A base that reached both steps in the period before `newDay`, and claimed neither. */
    const reached = (): Base => {
        const founded = found(pack);
        return won(
            { ...founded, buildings: { ...founded.buildings, storehouse: [1] } },
            minuteBefore
        );
    };
    const items = (base: Base) =>
        (base.items["crate-alpha"] ?? 0) - (found(pack).items["crate-alpha"] ?? 0);
    const steps = (base: Base, at: Date) =>
        questStatuses(pack, base, at).map((quest) => ({
            periodStart: quest.periodStart,
            resetsAt: quest.resetsAt,
            ...quest.steps[0],
        }));

    it("pays the period that ended once after the server ahead delivered it", () => {
        // The server ahead settles past the reset, which delivers both steps of the period before.
        const delivered = settle(pack, reached(), ahead);
        expect(items(delivered)).toBe(2);

        // The server behind shows the new period, as a claim there would count it.
        expect(steps(delivered, behind)).toMatchObject([
            { periodStart: newDay, resetsAt: periodEnd, reached: true, claimed: false },
            { periodStart: newDay, resetsAt: periodEnd, points: 0, reached: false },
        ]);

        // Its claim and its facts count in the new period, which the server ahead sees as such.
        const behindSide = settle(pack, delivered, behind);
        const claimed = claimQuestStep(pack, behindSide, "reach", 0, behind).base;
        const scored = won(claimed, behind);
        const paid = claimQuestStep(pack, scored, "count", 0, behind).base;
        expect(items(paid)).toBe(4);
        expect(steps(paid, ahead)).toMatchObject([
            { periodStart: newDay, claimed: true },
            { periodStart: newDay, points: 1, claimed: true },
        ]);
        for (const at of [behind, ahead]) {
            for (const questId of ["reach", "count"]) {
                expect(() => claimQuestStep(pack, paid, questId, 0, at)).toThrow(
                    code("ALREADY_CLAIMED")
                );
            }
        }

        // The next period works as usual.
        const next = settle(pack, paid, periodEnd);
        expect(items(next)).toBe(4);
        expect(steps(next, periodEnd)).toMatchObject([
            { periodStart: periodEnd, reached: true, claimed: false },
            { periodStart: periodEnd, points: 0, claimed: false },
        ]);
    });

    it("pays the period that ended once when the server behind claimed it first", () => {
        const behindSide = settle(pack, reached(), behind);
        const claimed = claimQuestStep(
            pack,
            claimQuestStep(pack, behindSide, "reach", 0, behind).base,
            "count",
            0,
            behind
        ).base;
        expect(items(claimed)).toBe(2);

        // The server ahead delivers nothing more for that period, and the new one starts empty.
        const delivered = settle(pack, claimed, ahead);
        expect(items(delivered)).toBe(2);
        const paid = claimQuestStep(pack, delivered, "reach", 0, ahead).base;
        expect(items(paid)).toBe(3);

        // Back on the server behind, that claim counts already, and so does the base's settle.
        expect(steps(paid, behind)).toMatchObject([
            { periodStart: newDay, claimed: true },
            { periodStart: newDay, points: 0, claimed: false },
        ]);
        expect(() => claimQuestStep(pack, paid, "reach", 0, behind)).toThrow(
            code("ALREADY_CLAIMED")
        );
        expect(() => claimQuestStep(pack, paid, "count", 0, behind)).toThrow(
            code("STEP_NOT_REACHED")
        );
    });
});

describe("a refund", () => {
    const pack = parseContentPack({
        ...files,
        products: [{ id: "pack", reward: { items: { "crate-alpha": 1 } } }],
        quests: {
            quests: [
                {
                    id: "buy",
                    reset: "daily",
                    steps: [{ count: { on: "receipt.granted", points: 1 }, target: 1, reward }],
                },
            ],
        },
    });

    it("takes back on the server behind what a purchase counted in the new period", () => {
        const settled = settle(pack, found(pack), ahead);
        const { base, grant } = grantReceipt(
            pack,
            settled,
            getProduct(pack, "pack"),
            "fake",
            ahead
        );
        const paid = claimQuestStep(pack, base, "buy", 0, ahead).base;
        expect(paid.questProgress).toMatchObject([{ periodStart: newDay, claimedSteps: [0] }]);

        const refunded = retractReceipt(paid, grant, { at: behind, unfinalizedEventPoints: [] });
        expect(refunded.base.questProgress).toMatchObject([
            { periodStart: newDay, points: { 0: 0 }, claimedSteps: [] },
        ]);
        expect(refunded.base.items).toEqual({});
    });
});

describe("a quest chain", () => {
    const pack = parseContentPack({
        ...files,
        quests: {
            quests: [
                {
                    id: "first",
                    reset: "none",
                    steps: [{ reach: [{ buildingId: "alpha-producer", level: 1 }], reward }],
                },
                {
                    id: "next",
                    reset: "none",
                    after: "first",
                    steps: [{ count: { on: "quest.claimed", points: 1 }, target: 1, reward }],
                },
            ],
        },
    });

    it("counts the final claim on the server behind in the quest it opens", () => {
        const founded = found(pack);
        const ready = { ...founded, buildings: { ...founded.buildings, "alpha-producer": [1] } };
        const settledAhead = settle(pack, ready, ahead);

        const claimed = claimQuestStep(pack, settledAhead, "first", 0, behind).base;
        expect(claimed.questProgress.find(({ questId }) => questId === "first")).toMatchObject({
            completedAt: behind,
        });
        expect(questStatuses(pack, claimed, behind)[1]).toMatchObject({
            locked: false,
            steps: [{ points: 1, reached: true }],
        });
    });
});
