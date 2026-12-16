import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    dropChances,
    MAX_RANDOM_LIMIT,
    parseContentPack,
    rollDrop,
    type DropTable,
} from "../src/index.js";
import { everyValueBelow, fixedRandom } from "./fixed-random.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: [...load("resources.json"), { id: "gems", premium: true }],
    buildings: load("buildings.json"),
    items: load("items.json"),
};

const egg = {
    id: "egg",
    entries: [
        { id: "rare", weight: 3, reward: { items: { "builder-8h": 1 } } },
        { id: "some", weight: 27, reward: { resources: { alpha: 10, gems: 1 } } },
        { id: "many", weight: 70, reward: { resources: { alpha: 5 }, items: { "speedup-1m": 2 } } },
    ],
};

const withDrops = (drops: unknown) => () => parseContentPack({ ...files, drops });
const tableOf = (drops: unknown): DropTable => withDrops(drops)().drops[0];

describe("drop tables in the pack", () => {
    it("are optional, and show their chances unless they say otherwise", () => {
        expect(parseContentPack(files).drops).toEqual([]);

        const pack = parseContentPack({
            ...files,
            drops: [
                egg,
                { id: "empty", showOdds: false, entries: [{ id: "none", weight: 1, reward: {} }] },
            ],
        });

        expect(pack.drops.map(({ id, showOdds }) => ({ id, showOdds }))).toEqual([
            { id: "egg", showOdds: true },
            { id: "empty", showOdds: false },
        ]);
        expect(pack.drops[1].entries[0].reward).toEqual({ resources: {}, items: {} });
    });

    it.each([
        ["a repeated table id", [egg, egg], /duplicate drop table "egg"/],
        [
            "a repeated entry id",
            [{ ...egg, entries: [egg.entries[0], egg.entries[0]] }],
            /duplicate entry of "egg" "rare"/,
        ],
        ["a table without entries", [{ id: "egg", entries: [] }], /at least one entry/],
        ["a weight of 0", [{ ...egg, entries: [{ ...egg.entries[0], weight: 0 }] }], /weight/],
        [
            "a weight that isn't whole",
            [{ ...egg, entries: [{ ...egg.entries[0], weight: 1.5 }] }],
            /weight/,
        ],
        ["a missing weight", [{ ...egg, entries: [{ id: "rare", reward: {} }] }], /weight/],
        ["a missing reward", [{ ...egg, entries: [{ id: "rare", weight: 1 }] }], /reward/],
        [
            "an unknown resource",
            [{ ...egg, entries: [{ id: "rare", weight: 1, reward: { resources: { gold: 1 } } }] }],
            /unknown resource "gold"/,
        ],
        [
            "an unknown item",
            [{ ...egg, entries: [{ id: "rare", weight: 1, reward: { items: { relic: 1 } } }] }],
            /unknown item "relic"/,
        ],
        [
            "an amount that isn't a positive whole number",
            [
                {
                    ...egg,
                    entries: [{ id: "rare", weight: 1, reward: { items: { "speedup-1m": 0 } } }],
                },
            ],
            /items/,
        ],
        [
            "an amount that 10,000 rolls would take past the largest safe whole number",
            [
                {
                    ...egg,
                    entries: [
                        { id: "rare", weight: 1, reward: { resources: { gems: 900_719_925_475 } } },
                    ],
                },
            ],
            /at most 900719925474, so that 10000 rolls stay a whole number/,
        ],
        // The guarantee is a later feature; until then it is a field like any unknown one.
        ["a guarantee", [{ ...egg, guarantee: { within: 30, entries: ["rare"] } }], /guarantee/],
        [
            "weights that add up to more than a random source rolls",
            [
                {
                    ...egg,
                    entries: [
                        { id: "a", weight: MAX_RANDOM_LIMIT, reward: {} },
                        { id: "b", weight: 1, reward: {} },
                    ],
                },
            ],
            /weights add up to more than 281474976710655/,
        ],
    ])("refuse %s", (_, drops, message) => {
        expect(withDrops(drops)).toThrow(message);
    });

    it("accept the largest amount that 10,000 rolls keep a safe whole number", () => {
        const entries = [
            { id: "rich", weight: 1, reward: { items: { "speedup-1m": 900_719_925_474 } } },
        ];

        expect(withDrops([{ id: "egg", entries }])).not.toThrow();
    });

    it("refuse a chance players would see as 0%, unless the table hides its chances", () => {
        const entries = [
            { id: "jackpot", weight: 1, reward: {} },
            { id: "nothing", weight: 2_000_000, reward: {} },
        ];

        expect(withDrops([{ id: "egg", entries }])).toThrow(/a chance of 1 in 2000001 shows as 0%/);
        expect(withDrops([{ id: "egg", showOdds: false, entries }])).not.toThrow();
        // Half of the smallest step rounds up to it.
        const half = [entries[0], { ...entries[1], weight: 1_999_999 }];
        expect(dropChances(tableOf([{ id: "egg", entries: half }]))[0].chance).toBe(0.0001);
    });
});

describe("rolling on a table", () => {
    it("picks each entry exactly for its share of the weights", () => {
        const table = tableOf([egg]);
        const random = fixedRandom(everyValueBelow(100));

        const rolled = rollDrop(table, 100, random);

        expect(rolled.entries).toEqual([
            { entryId: "rare", times: 3 },
            { entryId: "some", times: 27 },
            { entryId: "many", times: 70 },
        ]);
        expect(random.asked).toBe(100);
    });

    it("maps each number to the entry whose share holds it", () => {
        const table = tableOf([egg]);
        const entryOf = (value: number) => rollDrop(table, 1, fixedRandom([value])).entries;

        expect(entryOf(0)).toEqual([{ entryId: "rare", times: 1 }]);
        expect(entryOf(2)).toEqual([{ entryId: "rare", times: 1 }]);
        expect(entryOf(3)).toEqual([{ entryId: "some", times: 1 }]);
        expect(entryOf(29)).toEqual([{ entryId: "some", times: 1 }]);
        expect(entryOf(30)).toEqual([{ entryId: "many", times: 1 }]);
        expect(entryOf(99)).toEqual([{ entryId: "many", times: 1 }]);
    });

    it("rolls each time on its own and adds up what the rolls give", () => {
        const table = tableOf([egg]);

        const rolled = rollDrop(table, 4, fixedRandom([50, 10, 99, 0]));

        expect(rolled).toEqual({
            drop: "egg",
            entries: [
                { entryId: "rare", times: 1 },
                { entryId: "some", times: 1 },
                { entryId: "many", times: 2 },
            ],
            reward: {
                resources: { alpha: 20, gems: 1 },
                items: { "builder-8h": 1, "speedup-1m": 4 },
            },
        });
    });

    it("gives nothing for an empty reward", () => {
        const table = tableOf([
            {
                id: "maybe",
                entries: [
                    { id: "nothing", weight: 1, reward: {} },
                    { id: "something", weight: 1, reward: { resources: { alpha: 1 } } },
                ],
            },
        ]);

        expect(rollDrop(table, 2, fixedRandom([0, 0]))).toEqual({
            drop: "maybe",
            entries: [{ entryId: "nothing", times: 2 }],
            reward: { resources: {}, items: {} },
        });
    });

    it("asks the random source for a number below the sum of the weights, and checks it", () => {
        const table = tableOf([egg]);
        const asked: Array<number> = [];
        const answering = (value: number) => ({
            below: (limit: number) => {
                asked.push(limit);
                return value;
            },
        });

        rollDrop(table, 1, answering(0));
        expect(asked).toEqual([100]);
        for (const wrong of [100, -1, 0.5, Number.NaN]) {
            expect(() => rollDrop(table, 1, answering(wrong))).toThrow(/a random source answered/);
        }
    });
});

describe("the chances of a table", () => {
    it("come from the weights that are rolled and add up to 100", () => {
        const chances = dropChances(tableOf([egg]));

        expect(chances).toEqual([
            { entryId: "rare", reward: { resources: {}, items: { "builder-8h": 1 } }, chance: 3 },
            {
                entryId: "some",
                reward: { resources: { alpha: 10, gems: 1 }, items: {} },
                chance: 27,
            },
            { entryId: "many", reward: egg.entries[2].reward, chance: 70 },
        ]);
    });

    it.each([
        [
            [1, 1, 1],
            [33.3333, 33.3333, 33.3333],
        ],
        [
            [1, 2],
            [33.3333, 66.6667],
        ],
        [
            [1, 6],
            [14.2857, 85.7143],
        ],
        [
            [7, 9_993],
            [0.07, 99.93],
        ],
        [
            [1_000_000_000_007, 2_000_000_000_009, 3],
            [33.3333, 66.6667, 0],
        ],
    ])("round each one to 4 decimals: %j", (weights, expected) => {
        const entries = weights.map((weight, index) => ({ id: `e${index}`, weight, reward: {} }));
        const table = tableOf([{ id: "t", showOdds: false, entries }]);

        const chances = dropChances(table).map(({ chance }) => chance);

        expect(chances).toEqual(expected);
        const total = chances.reduce((sum, chance) => sum + chance, 0);
        expect(Math.abs(total - 100)).toBeLessThanOrEqual(0.00005 * weights.length);
    });
});
