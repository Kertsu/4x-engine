import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    DomainError,
    dropChances,
    foundBase,
    MAX_DROP_ROLLS,
    MAX_RANDOM_LIMIT,
    parseContentPack,
    rollDrop,
    useItem,
    type Base,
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

const code = (use: () => unknown) => {
    try {
        use();
    } catch (error) {
        if (error instanceof DomainError) {
            return error.code;
        }
        throw error;
    }
    return undefined;
};

const guaranteed = (guarantee: Record<string, unknown>) => [{ ...egg, guarantee }];

/** A guarantee that boot refuses, on `egg`. */
function guaranteeRefusals(): Array<[string, unknown, RegExp]> {
    return [
        ["a guarantee within 1 roll", guaranteed({ within: 1, entries: ["rare"] }), /within/],
        ["a guarantee within 2.5 rolls", guaranteed({ within: 2.5, entries: ["rare"] }), /within/],
        [
            "a guarantee within more rolls than a count holds",
            guaranteed({ within: 2 ** 31, entries: ["rare"] }),
            /within/,
        ],
        ["a guarantee without within", guaranteed({ entries: ["rare"] }), /within/],
        ["a guarantee without entries", guaranteed({ within: 30, entries: [] }), /at least one/],
        [
            "a guarantee of an entry the table doesn't have",
            guaranteed({ within: 30, entries: ["rare", "relic"] }),
            /"egg" has no entry "relic"/,
        ],
        [
            "a guarantee that names an entry twice",
            guaranteed({ within: 30, entries: ["rare", "rare"] }),
            /"rare" is named twice/,
        ],
        [
            "an unknown count",
            guaranteed({ within: 30, entries: ["rare"], count: "alliance" }),
            /count/,
        ],
        [
            "another field in a guarantee",
            guaranteed({ within: 30, entries: ["rare"], expires: 7 }),
            /expires/,
        ],
    ];
}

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
        ...guaranteeRefusals(),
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

describe("drop items", () => {
    const pack = parseContentPack({
        ...files,
        items: [
            ...files.items,
            { id: "egg", effect: { type: "drop", drop: "egg" } },
            { id: "nest", effect: { type: "drop", drop: "nest" } },
        ],
        drops: [
            egg,
            {
                id: "nest",
                entries: [
                    { id: "eggs", weight: 1, reward: { items: { egg: 2, nest: 1 } } },
                    { id: "nothing", weight: 1, reward: {} },
                ],
            },
        ],
        events: [
            {
                id: "hatching",
                durationSeconds: 60,
                rules: [
                    {
                        on: "item.used",
                        where: { itemId: "egg" },
                        points: { per: "count", points: 1 },
                    },
                ],
            },
        ],
    });
    const t0 = new Date("2026-01-01T00:00:00Z");
    const ready = (extra: Partial<Base> = {}): Base => ({
        ...foundBase(pack, { id: "c1", accountId: "a1", homeWorldId: "world" }, t0),
        resources: { alpha: 0, beta: 0, gems: 0 },
        resourcesAt: t0,
        buildings: {},
        ...extra,
    });

    it("roll once for each item used, in one use", () => {
        const random = fixedRandom([0, 3, 30, 31, 32, 33, 34, 35, 36, 99]);

        const { base, opened } = useItem(pack, ready({ items: { egg: 12 } }), "egg", t0, {
            count: 10,
            random,
        });

        expect(random.asked).toBe(10);
        expect(base.items.egg).toBe(2);
        expect(opened).toEqual({
            drop: "egg",
            entries: [
                { entryId: "rare", times: 1 },
                { entryId: "some", times: 1 },
                { entryId: "many", times: 8 },
            ],
            reward: {
                resources: { alpha: 50, gems: 1 },
                items: { "builder-8h": 1, "speedup-1m": 16 },
                debtPaid: {},
            },
        });
        expect(base.resources).toMatchObject({ alpha: 50, gems: 1 });
        expect(base.items).toMatchObject({ "builder-8h": 1, "speedup-1m": 16 });
    });

    it("roll nothing without enough items", () => {
        const random = fixedRandom([]);

        expect(
            code(() => useItem(pack, ready({ items: { egg: 2 } }), "egg", t0, { count: 3, random }))
        ).toBe("INSUFFICIENT_ITEMS");
        expect(random.asked).toBe(0);
    });

    it(`roll at most ${MAX_DROP_ROLLS} times in one use`, () => {
        const items = { egg: MAX_DROP_ROLLS + 1 };
        const random = fixedRandom(Array.from({ length: MAX_DROP_ROLLS }, () => 99));

        expect(
            code(() =>
                useItem(pack, ready({ items }), "egg", t0, { count: MAX_DROP_ROLLS + 1, random })
            )
        ).toBe("INVALID_COUNT");
        expect(random.asked).toBe(0);
        const { base, opened } = useItem(pack, ready({ items }), "egg", t0, {
            count: MAX_DROP_ROLLS,
            random,
        });
        expect(base.items.egg).toBe(1);
        expect(opened?.entries).toEqual([{ entryId: "many", times: MAX_DROP_ROLLS }]);
    });

    it("show what was really credited, after storage caps and debt", () => {
        const base = ready({
            resources: { alpha: 995, beta: 0, gems: 0 },
            debt: { gems: 3 },
            items: { egg: 4 },
        });

        const { base: opened, opened: result } = useItem(pack, base, "egg", t0, {
            count: 4,
            random: fixedRandom([3, 4, 5, 50]),
        });

        // 35 alpha and 3 gems came up: 5 alpha fit below the cap of 1000, and the gems paid the debt.
        expect(result?.reward).toEqual({
            resources: { alpha: 5 },
            items: { "speedup-1m": 2 },
            debtPaid: { gems: 3 },
        });
        expect(opened.resources).toMatchObject({ alpha: 1000, gems: 0 });
        expect(opened.debt).toEqual({});
    });

    it("leave a drop item they give unopened", () => {
        const { base, opened } = useItem(pack, ready({ items: { nest: 1 } }), "nest", t0, {
            random: fixedRandom([0]),
        });

        expect(base.items).toEqual({ nest: 1, egg: 2 });
        expect(opened?.reward.items).toEqual({ egg: 2, nest: 1 });
    });

    it("give nothing for an empty reward, and still count as used", () => {
        const window = {
            id: "w1",
            templateId: "hatching",
            startsAt: t0,
            endsAt: new Date(t0.getTime() + 60_000),
            createdAt: t0,
            worldIds: null,
        };
        const progress = {
            window,
            points: 0,
            claims: [],
            alliancePoints: {},
            worldPoints: {},
            delivered: false,
        };
        const before = ready({ items: { nest: 1, egg: 3 }, events: [progress] });

        const empty = useItem(pack, before, "nest", t0, { random: fixedRandom([1]) });
        expect(empty.opened).toEqual({
            drop: "nest",
            entries: [{ entryId: "nothing", times: 1 }],
            reward: { resources: {}, items: {}, debtPaid: {} },
        });
        expect(empty.base.items).toEqual({ nest: 0, egg: 3 });

        const hatched = useItem(pack, empty.base, "egg", t0, {
            count: 3,
            random: fixedRandom([99, 99, 99]),
        });
        expect(hatched.base.events[0].points).toBe(3);
    });

    it("must roll on a table the pack has", () => {
        const items = [...files.items, { id: "egg", effect: { type: "drop", drop: "golden-egg" } }];

        expect(() => parseContentPack({ ...files, items, drops: [egg] })).toThrow(
            /unknown drop table "golden-egg"/
        );
    });
});

const offer = (id: string, currency: string, rewardItems: Record<string, number>) => ({
    id,
    currency,
    price: 1,
    reward: { items: rewardItems },
});

const forSale = (...steps: Array<string>) =>
    expect.objectContaining({
        code: "HIDDEN_ODDS_FOR_SALE",
        message: expect.stringContaining(
            `drop table "egg" hides its chances but is for sale: ${steps.join(", ")}`
        ),
    });

describe("a table that hides its chances", () => {
    const hiddenEgg = { ...egg, showOdds: false };
    const items = [
        ...files.items,
        { id: "egg", effect: { type: "drop", drop: "egg" } },
        { id: "nest", effect: { type: "drop", drop: "nest" } },
        { id: "ticket", effect: { type: "resources", amounts: { alpha: 1 } } },
        { id: "pouch", effect: { type: "resources", amounts: { beta: 100 } } },
        { id: "box", effect: { type: "drop", drop: "box" } },
    ];
    const nest = {
        id: "nest",
        entries: [
            { id: "egg", weight: 1, reward: { items: { egg: 1 } } },
            { id: "again", weight: 1, reward: { items: { nest: 1 } } },
        ],
    };
    // Shows its chances, gives beta, and gives itself again.
    const box = {
        id: "box",
        entries: [
            { id: "beta", weight: 1, reward: { resources: { beta: 10 } } },
            { id: "again", weight: 1, reward: { items: { box: 1 } } },
        ],
    };
    const eggForBeta = offer("egg-for-beta", "beta", { egg: 1 });
    const packWith = (extra: Record<string, unknown>) => () =>
        parseContentPack({ ...files, items, drops: [hiddenEgg, nest, box], ...extra });

    it("starts when nothing sells it, also through a table that gives its own item", () => {
        const store = [offer("eggs-for-beta", "beta", { egg: 1, nest: 1 })];

        expect(packWith({ store })).not.toThrow();
        expect(
            packWith({ products: [{ id: "starter", reward: { items: { ticket: 1 } } }] })
        ).not.toThrow();
    });

    it("refuses a real-money product that gives it", () => {
        const products = [
            { id: "egg.pack", reward: { resources: { gems: 5 }, items: { egg: 1 } } },
        ];

        expect(packWith({ products })).toThrow(
            forSale('product "egg.pack" gives item "egg"', 'item "egg" rolls on drop table "egg"')
        );
    });

    it("refuses a product whose item unlocks a commander that gives it to its owner", () => {
        const call = { id: "call", effect: { type: "unlock", commander: "warden" } };
        const products = [{ id: "warden.pack", reward: { items: { call: 1 } } }];
        const withDuplicates = (duplicateItems?: object) =>
            packWith({
                items: [...items, call],
                commanders: [{ id: "warden", slots: ["leader"], duplicateItems }],
                products,
            });

        expect(withDuplicates()).not.toThrow();
        expect(withDuplicates({ egg: 1 })).toThrow(
            forSale(
                'product "warden.pack" gives item "call"',
                'item "call", used for owned commander "warden", gives item "egg"',
                'item "egg" rolls on drop table "egg"'
            )
        );
    });

    it("refuses an offer priced in a premium resource", () => {
        const store = [offer("egg-deal", "gems", { egg: 2 })];

        expect(packWith({ store })).toThrow(
            forSale(
                'offer "egg-deal", priced in premium "gems", gives item "egg"',
                'item "egg" rolls on drop table "egg"'
            )
        );
    });

    it("refuses one that another table gives, also in circles", () => {
        const store = [offer("nest-deal", "gems", { nest: 1 })];

        expect(packWith({ store })).toThrow(
            forSale(
                'offer "nest-deal", priced in premium "gems", gives item "nest"',
                'item "nest" rolls on drop table "nest"',
                'entry "egg" gives item "egg"',
                'item "egg" rolls on drop table "egg"'
            )
        );
        // The nest's own table hides its chances too, and is named on its own.
        const bothHidden = () =>
            parseContentPack({
                ...files,
                items,
                drops: [hiddenEgg, { ...nest, showOdds: false }, box],
                store,
            });
        expect(bothHidden).toThrow(
            /drop table "egg" hides .*; drop table "nest" hides its chances but is for sale: offer "nest-deal"/
        );
    });

    it("refuses one bought with a ticket that is sold", () => {
        const products = [{ id: "tickets", reward: { items: { ticket: 10 } } }];
        const store = [offer("egg-for-ticket", "ticket", { egg: 1 })];

        expect(packWith({ products, store })).toThrow(
            forSale(
                'product "tickets" gives item "ticket"',
                'offer "egg-for-ticket", priced in item "ticket", gives item "egg"',
                'item "egg" rolls on drop table "egg"'
            )
        );
        // A ticket nobody sells buys nothing that counts.
        expect(packWith({ store })).not.toThrow();
    });

    it("refuses one bought with a resource that a product gives", () => {
        const products = [{ id: "beta.pack", reward: { resources: { beta: 1000 } } }];

        expect(packWith({ products, store: [eggForBeta] })).toThrow(
            forSale(
                'product "beta.pack" gives resource "beta"',
                'offer "egg-for-beta", priced in resource "beta", gives item "egg"',
                'item "egg" rolls on drop table "egg"'
            )
        );
    });

    it("refuses one bought with a resource that an entry of a table for sale gives, in circles", () => {
        const store = [offer("box-deal", "gems", { box: 1 }), eggForBeta];

        expect(packWith({ store })).toThrow(
            forSale(
                'offer "box-deal", priced in premium "gems", gives item "box"',
                'item "box" rolls on drop table "box"',
                'entry "beta" gives resource "beta"',
                'offer "egg-for-beta", priced in resource "beta", gives item "egg"',
                'item "egg" rolls on drop table "egg"'
            )
        );
    });

    it("refuses one bought with a resource that an item for sale gives", () => {
        const products = [{ id: "pouches", reward: { items: { pouch: 1 } } }];

        expect(packWith({ products, store: [eggForBeta] })).toThrow(
            forSale(
                'product "pouches" gives item "pouch"',
                'item "pouch" gives resource "beta"',
                'offer "egg-for-beta", priced in resource "beta", gives item "egg"',
                'item "egg" rolls on drop table "egg"'
            )
        );
    });

    it("starts when the resource it is bought with is sold by nothing", () => {
        // Alpha is sold, in a product and through an item; beta, which buys the egg, is not.
        const products = [
            { id: "alpha.pack", reward: { resources: { alpha: 1000 }, items: { ticket: 1 } } },
        ];
        const store = [offer("box-for-alpha", "alpha", { box: 1 }), eggForBeta];

        expect(
            packWith({ products, store: [offer("ticket-deal", "gems", { ticket: 1 }), eggForBeta] })
        ).not.toThrow();
        // The box gives beta, so once alpha buys a box the egg is for sale.
        expect(packWith({ products, store })).toThrow(
            forSale('product "alpha.pack" gives resource "alpha"')
        );
    });

    it("may be sold once it shows its chances", () => {
        const products = [{ id: "egg.pack", reward: { items: { egg: 1 } } }];

        expect(() =>
            parseContentPack({ ...files, items, drops: [egg, nest, box], products })
        ).not.toThrow();
    });
});
