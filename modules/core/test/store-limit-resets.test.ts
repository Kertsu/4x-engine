import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    DomainError,
    foundBase,
    parseContentPack,
    purchaseOffer,
    storeOf,
    type Base,
    type ContentPack,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    items: load("items.json"),
    // 1 March 2026 is a Sunday and 1 April a Wednesday. A day starts at 04:00 UTC.
    time: { dayStartsAtHourUtc: 4, weekStartsOn: "sunday" },
};

type Resets = "daily" | "weekly" | "monthly" | undefined;

const offer = (id: string, limitResets: Resets, limit = 2) => ({
    id,
    currency: "beta",
    price: 10,
    reward: { resources: { alpha: 1 } },
    limit,
    ...(limitResets && { limitResets }),
});
const packOf = (...offers: Array<unknown>) => parseContentPack({ ...files, store: offers });
const pack = packOf(
    offer("daily", "daily"),
    offer("weekly", "weekly"),
    offer("monthly", "monthly"),
    offer("forever", undefined)
);

const at = (iso: string) => new Date(iso);
const justBefore = (iso: string) => new Date(Date.parse(iso) - 1);

const ready = (): Base => ({
    ...foundBase(
        pack,
        { id: "b1", accountId: "a1", homeWorldId: "world" },
        at("2026-01-01T00:00:00Z")
    ),
    resources: { alpha: 0, beta: 1000 },
    buildings: {},
});

/** Buys `offerId` at each time in turn, with `using` as the pack. */
const buy = (base: Base, offerId: string, times: Array<string | Date>, using = pack) =>
    times.reduce((bought, time) => purchaseOffer(using, bought, offerId, new Date(time)), base);

const buyAt = (base: Base, offerId: string, time: Date, using = pack) =>
    purchaseOffer(using, base, offerId, time);

const entry = (base: Base, offerId: string, time: Date, using: ContentPack = pack) =>
    storeOf(using, base, time).find(({ id }) => id === offerId);

const code = (fn: () => unknown) => {
    try {
        fn();
    } catch (error) {
        if (error instanceof DomainError) {
            return error.code;
        }
        throw error;
    }
    return undefined;
};

const reportIds = (base: Base) => base.reports.map(({ id }) => id);

describe("limitResets in the pack", () => {
    it("needs a limit, and is a day, a week or a month", () => {
        expect(() => packOf({ ...offer("deal", "daily"), limit: undefined })).toThrow(
            /limitResets needs a limit/
        );
        expect(() => packOf({ ...offer("deal", "daily"), limitResets: "hourly" })).toThrow(
            /limitResets/
        );
        expect(pack.store.map(({ limitResets }) => limitResets)).toEqual([
            "daily",
            "weekly",
            "monthly",
            undefined,
        ]);
    });
});

describe("a limit that resets", () => {
    it.each([
        [
            "daily",
            ["2026-03-30T04:00:00Z", "2026-03-30T20:00:00Z"],
            "2026-03-31T04:00:00Z",
            "2026-04-01T04:00:00Z",
        ],
        [
            "weekly",
            ["2026-03-22T04:00:00Z", "2026-03-25T12:00:00Z"],
            "2026-03-29T04:00:00Z",
            "2026-04-05T04:00:00Z",
        ],
        [
            "monthly",
            ["2026-03-01T04:00:00Z", "2026-03-20T12:00:00Z"],
            "2026-04-01T04:00:00Z",
            "2026-05-01T04:00:00Z",
        ],
    ])(
        "%s: buys up to the limit, refuses one more until the exact reset, then starts from 0",
        (offerId, purchases, reset, nextReset) => {
            const bought = buy(ready(), offerId, purchases);

            expect(code(() => buyAt(bought, offerId, justBefore(reset)))).toBe(
                "PURCHASE_LIMIT_REACHED"
            );
            expect(entry(bought, offerId, justBefore(reset))).toMatchObject({
                purchased: 2,
                remaining: 0,
                available: false,
                limitResetsAt: at(reset),
            });
            expect(entry(bought, offerId, at(reset))).toMatchObject({
                purchased: 0,
                remaining: 2,
                available: true,
                limitResetsAt: at(nextReset),
            });

            const again = buy(bought, offerId, [reset, reset]);
            expect(entry(again, offerId, at(reset))).toMatchObject({ purchased: 2, remaining: 0 });
            expect(code(() => buyAt(again, offerId, justBefore(nextReset)))).toBe(
                "PURCHASE_LIMIT_REACHED"
            );
            expect(again.purchases[offerId]).toBe(4);
            expect(again.resources.beta).toBe(960);
            expect(reportIds(again)).toEqual([1, 2, 3, 4].map((n) => `purchase:${offerId}:${n}`));
        }
    );

    it("starts a month in the middle of a week without starting the week", () => {
        const sunday = "2026-03-29T04:00:00Z";
        const bought = buy(buy(ready(), "weekly", [sunday, sunday]), "monthly", [sunday, sunday]);
        const monthStarts = "2026-04-01T04:00:00Z";

        for (const offerId of ["weekly", "monthly"]) {
            expect(code(() => buyAt(bought, offerId, justBefore(monthStarts)))).toBe(
                "PURCHASE_LIMIT_REACHED"
            );
        }
        expect(entry(bought, "monthly", at(monthStarts))).toMatchObject({ purchased: 0 });
        expect(entry(bought, "weekly", at(monthStarts))).toMatchObject({
            purchased: 2,
            limitResetsAt: at("2026-04-05T04:00:00Z"),
        });
        expect(buy(bought, "monthly", [monthStarts]).purchases.monthly).toBe(3);
        expect(code(() => buy(bought, "weekly", [monthStarts]))).toBe("PURCHASE_LIMIT_REACHED");
    });

    it("doesn't carry unused purchases over to the next period", () => {
        const once = buy(ready(), "daily", ["2026-03-30T05:00:00Z"]);
        const nextDay = "2026-03-31T04:00:00Z";

        expect(entry(once, "daily", at(nextDay))).toMatchObject({ purchased: 0, remaining: 2 });
        const twice = buy(once, "daily", [nextDay, nextDay]);
        expect(code(() => buy(twice, "daily", [nextDay]))).toBe("PURCHASE_LIMIT_REACHED");
    });

    it("keeps a limit without limitResets for life", () => {
        const bought = buy(ready(), "forever", ["2026-03-30T05:00:00Z", "2026-03-30T06:00:00Z"]);
        const muchLater = at("2027-06-01T12:00:00Z");

        expect(code(() => buyAt(bought, "forever", muchLater))).toBe("PURCHASE_LIMIT_REACHED");
        expect(entry(bought, "forever", muchLater)).toMatchObject({
            purchased: 2,
            remaining: 0,
            limitResetsAt: null,
        });
    });

    it("lets a base that was away for months buy again, and its report ids go on", () => {
        const bought = buy(ready(), "daily", ["2026-01-01T05:00:00Z", "2026-01-01T06:00:00Z"]);
        const back = at("2026-06-15T09:30:00Z");

        expect(entry(bought, "daily", back)).toMatchObject({
            purchased: 0,
            remaining: 2,
            limitResetsAt: at("2026-06-16T04:00:00Z"),
        });
        const again = buy(bought, "daily", [back, back]);
        expect(code(() => buyAt(again, "daily", back))).toBe("PURCHASE_LIMIT_REACHED");
        expect(reportIds(again).slice(2)).toEqual(["purchase:daily:3", "purchase:daily:4"]);
    });

    it("never repeats a report id, whatever the period", () => {
        const times = ["2026-03-30T05:00:00Z", "2026-03-31T05:00:00Z", "2026-04-01T05:00:00Z"];
        let base = ready();
        for (const offerId of ["daily", "weekly", "monthly"]) {
            for (const time of times) {
                if (entry(base, offerId, at(time))?.available) {
                    base = buy(base, offerId, [time]);
                }
            }
        }

        const ids = reportIds(base);
        expect(ids).toHaveLength(8);
        expect(new Set(ids).size).toBe(ids.length);
    });
});

describe("a server whose clock is behind", () => {
    const resetAt = at("2026-03-31T04:00:00Z");
    const ahead = new Date(resetAt.getTime() + 5);
    const behind = new Date(resetAt.getTime() - 5);

    it("counts what one ahead bought in the next period, and doesn't start from 0", () => {
        const yesterday = buy(ready(), "daily", ["2026-03-30T05:00:00Z"]);
        const boughtAhead = buyAt(buyAt(yesterday, "daily", ahead), "daily", ahead);

        expect(entry(boughtAhead, "daily", behind)).toMatchObject({
            purchased: 2,
            remaining: 0,
            limitResetsAt: at("2026-04-01T04:00:00Z"),
        });
        expect(code(() => buyAt(boughtAhead, "daily", behind))).toBe("PURCHASE_LIMIT_REACHED");
    });

    it("counts its own purchase in the period that one ahead already began", () => {
        const onceAhead = buyAt(ready(), "daily", ahead);
        const thenBehind = buyAt(onceAhead, "daily", behind);

        expect(thenBehind.periodPurchases.daily).toEqual({
            since: resetAt,
            count: 2,
            lastAt: ahead,
        });
        expect(code(() => buyAt(thenBehind, "daily", ahead))).toBe("PURCHASE_LIMIT_REACHED");
        expect(entry(thenBehind, "daily", at("2026-04-01T04:00:00Z"))).toMatchObject({
            purchased: 0,
        });
    });
});

/** The pack with only the offer "deal", resetting as given. */
const dealIn = (limitResets: Resets, limit = 2) => packOf(offer("deal", limitResets, limit));

const bought = (limitResets: Resets, times: Array<string>, limit = 2) =>
    buy(ready(), "deal", times, dealIn(limitResets, limit));

describe("a pack update that changes limitResets", () => {
    const monday = "2026-03-30T05:00:00Z";
    const tuesday = "2026-03-31T05:00:00Z";
    const later = at("2026-03-31T18:00:00Z");
    const countAfter = (base: Base, limitResets: Resets, limit = 2) =>
        entry(base, "deal", later, dealIn(limitResets, limit))?.purchased;

    it("added: counts the purchases since the period began, as far as they are known", () => {
        // Each one known to be today.
        expect(countAfter(bought(undefined, [tuesday, tuesday]), "daily")).toBe(2);
        // The first one is yesterday, so only the last one is known to be today.
        expect(countAfter(bought(undefined, [monday, tuesday]), "daily")).toBe(1);
        expect(countAfter(bought(undefined, [monday, monday]), "daily")).toBe(0);
    });

    it("removed: counts every purchase ever, under the same limit for life", () => {
        const base = bought("daily", [monday, monday, tuesday]);

        expect(countAfter(base, undefined, 3)).toBe(3);
        expect(code(() => buyAt(base, "deal", later, dealIn(undefined, 3)))).toBe(
            "PURCHASE_LIMIT_REACHED"
        );
    });

    it("daily to weekly: counts the last day's purchases, as they are this week's", () => {
        // Monday's two aren't known any more, only Tuesday's.
        const base = bought("daily", [monday, monday, tuesday], 2);

        expect(countAfter(base, "weekly", 3)).toBe(1);
        expect(countAfter(bought("daily", ["2026-03-28T05:00:00Z"]), "weekly", 3)).toBe(0);
    });

    it("weekly to daily: counts the last purchase if it was today", () => {
        expect(countAfter(bought("weekly", [monday, monday, tuesday], 3), "daily")).toBe(1);
        expect(countAfter(bought("weekly", [monday, monday], 3), "daily")).toBe(0);
        // A week that began today holds only today's purchases.
        const sunday = "2026-03-29T05:00:00Z";
        const startOfWeek = buy(ready(), "deal", [sunday, sunday], dealIn("weekly", 3));
        expect(
            entry(startOfWeek, "deal", at("2026-03-29T18:00:00Z"), dealIn("daily", 3))
        ).toMatchObject({ purchased: 2 });
    });

    it("an offer that leaves and comes back keeps its count and its report ids", () => {
        const base = bought("daily", [tuesday, tuesday]);
        const withoutIt = packOf(offer("other", undefined));

        expect(code(() => buyAt(base, "deal", later, withoutIt))).toBe("UNKNOWN_OFFER");
        expect(storeOf(withoutIt, base, later).map(({ id }) => id)).toEqual(["other"]);

        // Back on the same day, the day's purchases still count; on the next, they don't.
        expect(countAfter(base, "daily")).toBe(2);
        expect(code(() => buyAt(base, "deal", later, dealIn("daily")))).toBe(
            "PURCHASE_LIMIT_REACHED"
        );
        const nextDay = at("2026-04-01T04:00:00Z");
        const again = buyAt(base, "deal", nextDay, dealIn("daily"));
        expect(entry(again, "deal", nextDay, dealIn("daily"))).toMatchObject({ purchased: 1 });
        // Back as weekly, only the day's count is known: Tuesday's two aren't any more.
        expect(entry(again, "deal", nextDay, dealIn("weekly", 5))).toMatchObject({
            purchased: 1,
        });
        expect(reportIds(again)).toEqual(["purchase:deal:1", "purchase:deal:2", "purchase:deal:3"]);
    });
});
