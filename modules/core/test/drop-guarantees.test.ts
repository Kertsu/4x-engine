import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    dropChances,
    foundBase,
    guaranteedIn,
    MAX_DROP_ROLLS,
    parseContentPack,
    rollCounting,
    shownDropCounts,
    useItem,
    type Base,
    type ContentPack,
    type DropCount,
    type DropTable,
    type RandomSource,
} from "../src/index.js";
import { fixedRandom } from "./fixed-random.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: [...load("resources.json"), { id: "gems", premium: true }],
    buildings: load("buildings.json"),
    items: load("items.json"),
};

/** Rolls below 3 give the rare entry, which a roll after 29 misses in a row gives for sure. */
const egg = {
    id: "egg",
    entries: [
        { id: "rare", weight: 3, reward: { items: { "builder-8h": 1 } } },
        { id: "some", weight: 27, reward: { resources: { alpha: 10 } } },
        { id: "many", weight: 70, reward: { items: { "speedup-1m": 2 } } },
    ],
    guarantee: { within: 30, entries: ["rare"] },
};

/** A miss on `egg`. */
const MISS = 99;

const packOf = (drops: Array<unknown>, items: Array<unknown> = []): ContentPack =>
    parseContentPack({ ...files, items: [...files.items, ...items], drops });
const tableOf = (table: unknown): DropTable => packOf([table]).drops[0];

/** Answers `values` in turn like fixedRandom, and keeps each limit it was asked for. */
function recording(values: Iterable<number>): RandomSource & { limits: Array<number> } {
    const random = fixedRandom(values);
    const limits: Array<number> = [];

    return {
        limits,
        below(limit) {
            limits.push(limit);
            return random.below(limit);
        },
    };
}

const repeat = <T>(value: T, times: number): Array<T> => Array.from({ length: times }, () => value);

/** The limits of `misses` normal rolls on `egg`, then one guaranteed roll. */
const untilGuaranteed = (misses: number) => [...repeat(100, misses), 3];

describe("a guaranteed roll", () => {
    const table = tableOf(egg);

    it("comes after 29 misses in a row, as the 30th, and picks only among the named entries", () => {
        const random = recording([...repeat(MISS, 29), 2]);

        const { rolled, misses } = rollCounting(table, 30, random, 0);

        expect(random.limits).toEqual(untilGuaranteed(29));
        expect(rolled.entries).toEqual([
            { entryId: "rare", times: 1 },
            { entryId: "many", times: 29 },
        ]);
        expect(misses).toBe(0);
    });

    it("never waits for a 31st: 29 misses leave the next roll guaranteed", () => {
        const first = rollCounting(table, 29, fixedRandom(repeat(MISS, 29)), 0);
        expect(first.misses).toBe(29);
        expect(guaranteedIn(table.guarantee!, first.misses)).toBe(1);

        const random = recording([0]);
        const next = rollCounting(table, 1, random, first.misses);

        expect(random.limits).toEqual([3]);
        expect(next.rolled.entries).toEqual([{ entryId: "rare", times: 1 }]);
        expect(next.misses).toBe(0);
    });

    it("starts again after a lucky roll, here the 12th", () => {
        const random = recording([...repeat(MISS, 11), 1, ...repeat(MISS, 29), 0]);

        const { rolled, misses } = rollCounting(table, 42, random, 0);

        expect(random.limits).toEqual([...repeat(100, 12), ...untilGuaranteed(29)]);
        expect(rolled.entries).toEqual([
            { entryId: "rare", times: 2 },
            { entryId: "many", times: 40 },
        ]);
        expect(misses).toBe(0);
    });

    it("starts again after a lucky roll just before the guaranteed one", () => {
        const random = recording([...repeat(MISS, 28), 2, MISS]);

        const { misses } = rollCounting(table, 30, random, 0);

        expect(random.limits).toEqual(repeat(100, 30));
        expect(misses).toBe(1);
    });

    it("comes up as often as needed in one use: 90 rolls hold 3", () => {
        const random = recording([
            ...repeat(MISS, 29),
            0,
            ...repeat(MISS, 29),
            1,
            ...repeat(MISS, 29),
            2,
        ]);

        const { rolled, misses } = rollCounting(table, 90, random, 0);

        expect(random.limits).toEqual([
            ...untilGuaranteed(29),
            ...untilGuaranteed(29),
            ...untilGuaranteed(29),
        ]);
        expect(rolled.entries).toEqual([
            { entryId: "rare", times: 3 },
            { entryId: "many", times: 87 },
        ]);
        expect(misses).toBe(0);
    });

    it("gives at least one in any 30 rolls in a row, whatever the count before", () => {
        for (let before = 0; before < 30; before++) {
            const random = recording(
                repeat(0, 30).map((_, roll) => (roll === 29 - before ? 0 : MISS))
            );

            const { rolled } = rollCounting(table, 30, random, before);

            expect(random.limits[29 - before]).toBe(3);
            expect(rolled.entries[0]).toEqual({ entryId: "rare", times: 1 });
        }
    });

    it("comes every other roll within 2, and not after a lucky one", () => {
        const two = tableOf({ ...egg, guarantee: { within: 2, entries: ["rare"] } });
        const random = recording([MISS, 0, MISS, 2, 1, MISS]);

        const { rolled, misses } = rollCounting(two, 6, random, 0);

        expect(random.limits).toEqual([100, 3, 100, 3, 100, 100]);
        expect(rolled.entries).toEqual([
            { entryId: "rare", times: 3 },
            { entryId: "many", times: 3 },
        ]);
        expect(misses).toBe(1);
    });

    it("picks among several entries by their own weights, from their own sum", () => {
        const several = tableOf({
            id: "box",
            entries: [
                { id: "gold", weight: 2, reward: {} },
                { id: "dust", weight: 95, reward: {} },
                { id: "silver", weight: 3, reward: {} },
            ],
            guarantee: { within: 2, entries: ["silver", "gold"] },
        });
        // A miss, then each of the 5 numbers below gold's and silver's weights once.
        const guaranteedValues = [0, 1, 2, 3, 4];
        const random = recording(guaranteedValues.flatMap((value) => [50, value]));

        const { rolled } = rollCounting(several, 10, random, 0);

        expect(random.limits).toEqual(repeat([100, 5], 5).flat());
        expect(rolled.entries).toEqual([
            { entryId: "gold", times: 2 },
            { entryId: "dust", times: 5 },
            { entryId: "silver", times: 3 },
        ]);
    });

    it("leaves the chances shown those of a normal roll", () => {
        expect(dropChances(table).map(({ chance }) => chance)).toEqual([3, 27, 70]);
    });

    it(`counts ${MAX_DROP_ROLLS} rolls one by one, fast`, () => {
        const two = tableOf({ ...egg, guarantee: { within: 2, entries: ["rare"] } });
        const secure: RandomSource = { below: (limit) => randomInt(limit) };

        const started = performance.now();
        const { rolled } = rollCounting(two, MAX_DROP_ROLLS, secure, 0);
        const took = performance.now() - started;

        const rare = rolled.entries.find(({ entryId }) => entryId === "rare")?.times ?? 0;
        // Every other roll at most is a miss, so at least half are rare.
        expect(rare).toBeGreaterThanOrEqual(MAX_DROP_ROLLS / 2);
        console.info(`${MAX_DROP_ROLLS} counted rolls took ${took.toFixed(1)} ms`);
        expect(took).toBeLessThan(1000);
    });
});

describe("after a pack update", () => {
    const table = tableOf(egg);

    it("a lower within makes the next roll guaranteed when the count is past it", () => {
        const lower = tableOf({ ...egg, guarantee: { within: 20, entries: ["rare"] } });
        expect(guaranteedIn(lower.guarantee!, 25)).toBe(1);
        expect(guaranteedIn(lower.guarantee!, 19)).toBe(1);
        expect(guaranteedIn(lower.guarantee!, 18)).toBe(2);
        const random = recording([1]);

        const { misses } = rollCounting(lower, 1, random, 25);

        expect(random.limits).toEqual([3]);
        expect(misses).toBe(0);
    });

    it("a higher within counts on from the same count", () => {
        const higher = tableOf({ ...egg, guarantee: { within: 40, entries: ["rare"] } });
        expect(guaranteedIn(higher.guarantee!, 25)).toBe(15);
        const random = recording([...repeat(MISS, 14), 0]);

        rollCounting(higher, 15, random, 25);

        expect(random.limits).toEqual(untilGuaranteed(14));
    });

    it("a table without a guarantee counts nothing", () => {
        const plain = tableOf({ ...egg, guarantee: undefined });
        const random = recording(repeat(MISS, 40));

        expect(rollCounting(plain, 40, random, 29).misses).toBe(0);
        expect(random.limits).toEqual(repeat(100, 40));
        expect(rollCounting(table, 1, fixedRandom([MISS]), 0).misses).toBe(1);
    });
});

const itemCount = (id: string, count: number): DropCount => ({
    drop: "egg",
    roller: { kind: "item", id },
    count,
});
const sharedCount = (count: number): DropCount => ({
    drop: "egg",
    roller: { kind: "shared" },
    count,
});

describe("a base's counts", () => {
    const items = [
        { id: "egg", effect: { type: "drop", drop: "egg" } },
        { id: "ticket", effect: { type: "drop", drop: "egg" } },
        { id: "box", effect: { type: "drop", drop: "box" } },
    ];
    const box = { id: "box", entries: [{ id: "x", weight: 1, reward: {} }] };
    const separate = packOf([egg, box], items);
    const shared = packOf(
        [{ ...egg, guarantee: { ...egg.guarantee, count: "shared" } }, box],
        items
    );
    const t0 = new Date("2026-01-01T00:00:00Z");
    const ready = (pack: ContentPack, dropCounts: Array<DropCount> = []): Base => ({
        ...foundBase(pack, { id: "c1", accountId: "a1" }, t0),
        resourcesAt: t0,
        buildings: {},
        items: { egg: 1000, ticket: 1000, box: 10 },
        dropCounts,
    });
    const use = (pack: ContentPack, base: Base, itemId: string, values: Array<number>) =>
        useItem(pack, base, itemId, t0, { count: values.length, random: recording(values) }).base;
    it("are each item's own with a separate count, and go on across uses", () => {
        let base = use(separate, ready(separate), "egg", repeat(MISS, 10));
        base = use(separate, base, "ticket", repeat(MISS, 5));
        base = use(separate, base, "egg", repeat(MISS, 3));

        expect(base.dropCounts).toEqual([itemCount("ticket", 5), itemCount("egg", 13)]);
        const random = recording([...repeat(MISS, 16), 0]);
        useItem(separate, base, "egg", t0, { count: 17, random });
        expect(random.limits).toEqual(untilGuaranteed(16));
    });

    it("are one for the table with a shared count", () => {
        let base = use(shared, ready(shared), "egg", repeat(MISS, 10));
        base = use(shared, base, "ticket", repeat(MISS, 5));

        expect(base.dropCounts).toEqual([sharedCount(15)]);
        const random = recording([...repeat(MISS, 14), 0]);
        useItem(shared, base, "ticket", t0, { count: 15, random });
        expect(random.limits).toEqual(untilGuaranteed(14));
    });

    it("keep no count of 0, so a lucky roll leaves none", () => {
        const base = use(separate, ready(separate, [itemCount("egg", 12)]), "egg", [MISS, 0]);

        expect(base.dropCounts).toEqual([]);
    });

    it("count nothing for a table without a guarantee", () => {
        const base = use(separate, ready(separate), "box", repeat(0, 10));

        expect(base.dropCounts).toEqual([]);
    });

    it("carry over in the player's favour from separate to shared, and back", () => {
        const before = ready(shared, [itemCount("egg", 10), itemCount("ticket", 20)]);
        expect(shownDropCounts(shared, before.dropCounts)).toEqual([
            { ...sharedCount(20), guaranteedIn: 10 },
        ]);

        const sharing = use(shared, before, "egg", [MISS]);
        expect(sharing.dropCounts).toEqual([sharedCount(21)]);

        expect(shownDropCounts(separate, sharing.dropCounts)).toEqual([
            { ...itemCount("egg", 21), guaranteedIn: 9 },
            { ...itemCount("ticket", 21), guaranteedIn: 9 },
        ]);
        const apart = use(separate, sharing, "egg", [MISS]);
        expect(apart.dropCounts).toEqual([itemCount("ticket", 21), itemCount("egg", 22)]);
    });

    it("stay while a guarantee is taken away, and count on when it is back", () => {
        const without = packOf([{ ...egg, guarantee: undefined }, box], items);
        const before = ready(without, [itemCount("egg", 20)]);

        const meanwhile = use(without, before, "egg", repeat(MISS, 5));
        expect(meanwhile.dropCounts).toEqual([itemCount("egg", 20)]);
        expect(shownDropCounts(without, meanwhile.dropCounts)).toEqual([]);

        const random = recording([...repeat(MISS, 9), 0]);
        useItem(separate, meanwhile, "egg", t0, { count: 10, random });
        expect(random.limits).toEqual(untilGuaranteed(9));
    });

    it("start from 0 for a guarantee added to a table, since misses there weren't counted", () => {
        const without = packOf([{ ...egg, guarantee: undefined }, box], items);
        const meanwhile = use(without, ready(without), "egg", repeat(MISS, 40));

        expect(shownDropCounts(separate, meanwhile.dropCounts)).toEqual([
            { ...itemCount("egg", 0), guaranteedIn: 30 },
            { ...itemCount("ticket", 0), guaranteedIn: 30 },
        ]);
    });

    it("stay with their table when an item rolls on another one now", () => {
        const moved = packOf(
            [egg, { ...egg, id: "nest" }, { ...box, guarantee: undefined }],
            [items[0], { id: "ticket", effect: { type: "drop", drop: "nest" } }, items[2]]
        );
        const before = ready(moved, [itemCount("ticket", 20), itemCount("egg", 3)]);

        const after = use(moved, before, "ticket", [MISS]);
        expect(after.dropCounts).toEqual([
            itemCount("ticket", 20),
            itemCount("egg", 3),
            { drop: "nest", roller: { kind: "item", id: "ticket" }, count: 1 },
        ]);
        // Rolling with the egg keeps the ticket's count on "egg", for when it comes back.
        expect(use(moved, after, "egg", [MISS]).dropCounts).toEqual([
            { drop: "nest", roller: { kind: "item", id: "ticket" }, count: 1 },
            itemCount("ticket", 20),
            itemCount("egg", 4),
        ]);
    });

    it("are listed for tables that show their chances, also at 0, and not for hidden ones", () => {
        const secret = { ...egg, id: "secret", showOdds: false };
        const pack = packOf(
            [egg, secret, { ...egg, id: "unused" }, box],
            [...items, { id: "key", effect: { type: "drop", drop: "secret" } }]
        );
        const counts = [
            itemCount("egg", 7),
            { drop: "secret", roller: { kind: "item", id: "key" }, count: 9 } as const,
        ];

        expect(shownDropCounts(pack, counts)).toEqual([
            { ...itemCount("egg", 7), guaranteedIn: 23 },
            { ...itemCount("ticket", 0), guaranteedIn: 30 },
        ]);
    });
});

describe("a guarantee and the rules on chances", () => {
    it("opens no way around hidden chances for sale", () => {
        const hidden = { ...egg, showOdds: false };
        const sold = () =>
            parseContentPack({
                ...files,
                items: [...files.items, { id: "egg", effect: { type: "drop", drop: "egg" } }],
                drops: [hidden],
                products: [{ id: "egg.pack", reward: { items: { egg: 1 } } }],
            });

        expect(sold).toThrow(/HIDDEN_ODDS_FOR_SALE/);
    });

    it("can't make a chance shown as 0% reachable: weights start at 1 and are checked alike", () => {
        const entries = [
            { id: "jackpot", weight: 1, reward: {} },
            { id: "nothing", weight: 2_000_000, reward: {} },
        ];
        const guarantee = { within: 2, entries: ["jackpot"] };

        expect(() => packOf([{ id: "egg", entries, guarantee }])).toThrow(/shows as 0%/);
        expect(() =>
            packOf([{ id: "egg", entries: [{ ...entries[0], weight: 0 }, entries[1]], guarantee }])
        ).toThrow(/weight/);
    });
});
