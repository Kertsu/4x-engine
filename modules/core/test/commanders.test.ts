import { describe, expect, it } from "vitest";

import {
    commanderLevel,
    DomainError,
    foundBase,
    parseContentPack,
    synthesizeCommander,
    useItem,
    type Base,
} from "../src/index.js";

const token = (id: string) => ({
    id,
    effect: { type: "resources", amounts: { food: 1 } },
});

const warden = {
    id: "warden",
    slots: ["leader", "companion"],
    synthesize: { itemCost: { fragment: 3 } },
    duplicateItems: { fragment: 2 },
};
const beetle = { id: "beetle", slots: ["companion"] };
const call = (id: string, commander: string) => ({ id, effect: { type: "unlock", commander } });
const files = {
    resources: [{ id: "food", defaultStorage: 100 }],
    buildings: [],
    items: [token("fragment"), call("warden-call", "warden"), call("beetle-call", "beetle")],
    commanders: [warden, beetle],
};

describe("commanders in the pack", () => {
    it("are optional, and keep their order", () => {
        expect(
            parseContentPack({ ...files, items: undefined, commanders: undefined }).commanders
        ).toEqual([]);
        const oneLevel = { levels: [{ xp: 0 }] };
        expect(parseContentPack(files).commanders).toEqual([
            { ...warden, ...oneLevel },
            { ...beetle, ...oneLevel },
        ]);
    });

    it.each([
        ["an id twice", [warden, warden], 'duplicate commander "warden"'],
        ["no slot", [{ ...warden, slots: [] }], "at least one slot"],
        ["no slots at all", [{ id: "warden" }], "commanders[0].slots"],
        ["an unknown slot", [{ ...warden, slots: ["rider"] }], "commanders[0].slots[0]"],
        ["a slot twice", [{ ...warden, slots: ["leader", "leader"] }], "named twice"],
        [
            "an unknown item to make it from",
            [{ ...warden, synthesize: { itemCost: { relic: 1 } } }],
            "commanders[0].synthesize.itemCost.relic",
        ],
        [
            "an unknown item for a second one",
            [{ ...warden, duplicateItems: { relic: 1 } }],
            "commanders[0].duplicateItems.relic",
        ],
        [
            "nothing to make it from",
            [{ ...warden, synthesize: { itemCost: {} } }],
            "at least one item",
        ],
        ["nothing for a second one", [{ ...warden, duplicateItems: {} }], "at least one item"],
        [
            "a part of an item",
            [{ ...warden, duplicateItems: { fragment: 0.5 } }],
            "commanders[0].duplicateItems.fragment",
        ],
        ["an unknown field", [{ ...warden, power: 5 }], "power"],
    ])("stop the boot with %s", (_, commanders, problem) => {
        expect(() => parseContentPack({ ...files, commanders })).toThrow(
            expect.objectContaining({
                code: "INVALID_CONTENT_PACK",
                message: expect.stringContaining(problem),
            })
        );
    });
});

const levels = [{ xp: 0 }, { xp: 10 }, { xp: 30 }];
const paid = { itemCost: { fragment: 4 } };

const parseWarden = (fields: object) =>
    parseContentPack({ ...files, commanders: [{ ...warden, ...fields }, beetle] }).commanders[0];

describe("the levels and stars of a commander", () => {
    it("may end below the last level, and levels need no stars", () => {
        expect(parseWarden({ levels }).stars).toBeUndefined();
        expect(
            parseWarden({ levels, stars: [{ maxLevel: 1 }, { ...paid, maxLevel: 2 }] }).stars
        ).toEqual([
            { cost: {}, maxLevel: 1 },
            { ...paid, cost: {}, maxLevel: 2 },
        ]);
    });

    it.each([
        ["no levels", { levels: [] }, "commanders[0].levels"],
        ["a first level above 0 xp", { levels: [{ xp: 5 }] }, "levels[0].xp"],
        ["xp that stays", { levels: [{ xp: 0 }, { xp: 5 }, { xp: 5 }] }, "levels[2].xp"],
        ["a part of an xp", { levels: [{ xp: 0 }, { xp: 0.5 }] }, "levels[1].xp"],
        ["no stars", { levels, stars: [] }, "commanders[0].stars"],
        ["a first star for items", { levels, stars: [{ ...paid, maxLevel: 1 }] }, "stars[0]"],
        [
            "a first star for resources",
            { levels, stars: [{ cost: { food: 1 }, maxLevel: 1 }] },
            "stars[0]",
        ],
        [
            "a later star without items",
            { levels, stars: [{ maxLevel: 1 }, { cost: { food: 1 }, maxLevel: 2 }] },
            "stars[1].itemCost",
        ],
        [
            "a cap that stays",
            { levels, stars: [{ maxLevel: 2 }, { ...paid, maxLevel: 2 }] },
            "stars[1].maxLevel",
        ],
        [
            "a cap over the last level",
            { levels, stars: [{ maxLevel: 1 }, { ...paid, maxLevel: 4 }] },
            "stars[1].maxLevel",
        ],
        ["a cap over the only level", { stars: [{ maxLevel: 2 }] }, "stars[0].maxLevel"],
        [
            "an unknown item",
            { levels, stars: [{ maxLevel: 1 }, { itemCost: { relic: 1 }, maxLevel: 2 }] },
            "stars[1].itemCost.relic",
        ],
        [
            "an unknown resource",
            { levels, stars: [{ maxLevel: 1 }, { ...paid, cost: { gold: 1 }, maxLevel: 2 }] },
            "stars[1].cost.gold",
        ],
    ])("stop the boot with %s", (_, fields, place) => {
        expect(() => parseWarden(fields)).toThrow(
            expect.objectContaining({
                code: "INVALID_CONTENT_PACK",
                message: expect.stringContaining(place),
            })
        );
    });
});

describe("the level of a commander", () => {
    const stars = [{ maxLevel: 1 }, { ...paid, maxLevel: 2 }, { ...paid, maxLevel: 3 }];
    const starred = parseWarden({ levels: [...levels, { xp: 50 }], stars });

    it.each([
        ["starts at 1", { xp: 0, stars: 3 }, { level: 1, maxLevel: 3 }],
        ["stays below a level's xp", { xp: 9, stars: 3 }, { level: 1, maxLevel: 3 }],
        ["rises exactly at it", { xp: 10, stars: 3 }, { level: 2, maxLevel: 3 }],
        ["ends at the cap of the last star", { xp: 1000, stars: 3 }, { level: 3, maxLevel: 3 }],
        ["stops at the cap of the stars", { xp: 30, stars: 2 }, { level: 2, maxLevel: 2 }],
        [
            "counts more stars than there are as the last",
            { xp: 50, stars: 9 },
            { level: 3, maxLevel: 3 },
        ],
    ])("%s", (_, owned, expected) => {
        expect(commanderLevel(starred, owned)).toEqual(expected);
    });

    it("rises to the last level without stars, and stays 1 without levels", () => {
        const owned = { xp: 30, stars: 1 };

        expect(commanderLevel(parseWarden({ levels }), owned)).toEqual({ level: 3, maxLevel: 3 });
        expect(commanderLevel(parseWarden({}), owned)).toEqual({ level: 1, maxLevel: 1 });
    });
});

const withItem = (effect: object) => () =>
    parseContentPack({ ...files, items: [...files.items, { id: "x", effect }] });

const withDuplicates = (duplicateItems: object) => () =>
    parseContentPack({ ...files, commanders: [{ ...warden, duplicateItems }, beetle] });

describe("an item that unlocks", () => {
    it("names a commander the pack has", () => {
        expect(withItem({ type: "unlock", commander: "relic" })).toThrow(
            /unknown commander "relic"[^]*items\[3\]\.effect\.commander/
        );
    });

    it("unlocks exactly one thing", () => {
        const both = { type: "unlock", commander: "warden", avatar: "default" };

        expect(withItem(both)).toThrow(/exactly one avatar, frame or commander/);
        expect(withItem({ type: "unlock" })).toThrow(/exactly one avatar, frame or commander/);
    });

    it("isn't among the duplicate items of its own commander", () => {
        expect(withDuplicates({ fragment: 1, "warden-call": 2 })).toThrow(
            /"warden-call" unlocks this commander itself[^]*commanders\[0\]\.duplicateItems\["warden-call"\]/
        );
        expect(withDuplicates({ "beetle-call": 1 })).not.toThrow();
    });
});

const pack = parseContentPack(files);
/** Both commanders are retired, and with them the items that unlock them. */
const retiredPack = parseContentPack({
    ...files,
    items: files.items.map((item, index) => (index === 0 ? item : { ...item, retired: true })),
    commanders: files.commanders.map((commander) => ({ ...commander, retired: true })),
});

const t0 = new Date("2026-01-01T00:00:00Z");
const now = new Date("2026-01-01T00:10:00Z");

/** What a commander has when a base gets it. */
const newOne = { xp: 0, stars: 1 };

const baseWith = (items: Record<string, number>, ...commanderIds: Array<string>): Base => ({
    ...foundBase(pack, { id: "b1", accountId: "a1", homeWorldId: "world" }, t0),
    items,
    commanders: commanderIds.map((commanderId) => ({ commanderId, unlockedAt: t0, ...newOne })),
});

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

describe("using an item that unlocks a commander", () => {
    it("gives a new one, with the time, for one item", () => {
        const { base } = useItem(
            pack,
            baseWith({ "beetle-call": 2 }, "warden"),
            "beetle-call",
            now
        );

        expect(base.commanders).toEqual([
            { commanderId: "warden", unlockedAt: t0, ...newOne },
            { commanderId: "beetle", unlockedAt: now, ...newOne },
        ]);
        expect(base.items).toEqual({ "beetle-call": 1 });
    });

    it("gives the duplicate items of one the base owns, and keeps its time", () => {
        const owner = baseWith({ "warden-call": 1, fragment: 1 }, "warden");
        const { base } = useItem(pack, owner, "warden-call", now);

        expect(base.items).toEqual({ "warden-call": 0, fragment: 3 });
        expect(base.commanders).toEqual(owner.commanders);
    });

    it("is refused for one the base owns that has no duplicate items", () => {
        const owner = baseWith({ "beetle-call": 1 }, "beetle");

        expect(code(() => useItem(pack, owner, "beetle-call", now))).toBe("ALREADY_UNLOCKED");
    });

    it("needs the item, one at a time", () => {
        for (const owner of [baseWith({}), baseWith({}, "warden")]) {
            expect(code(() => useItem(pack, owner, "warden-call", now))).toBe("INSUFFICIENT_ITEMS");
        }
        const rich = baseWith({ "warden-call": 5 });
        expect(code(() => useItem(pack, rich, "warden-call", now, { count: 2 }))).toBe(
            "INVALID_COUNT"
        );
    });

    it("works the same once the commander is retired", () => {
        const items = { "warden-call": 1 };

        expect(useItem(retiredPack, baseWith(items), "warden-call", now).base).toMatchObject({
            items: { "warden-call": 0 },
            commanders: [{ commanderId: "warden", unlockedAt: now, ...newOne }],
        });
        const owner = baseWith(items, "warden");
        expect(useItem(retiredPack, owner, "warden-call", now).base).toMatchObject({
            items: { "warden-call": 0, fragment: 2 },
            commanders: [{ commanderId: "warden", unlockedAt: t0, ...newOne }],
        });
    });
});

const synthesize = (base: Base, commanderId = "warden", from = pack) =>
    synthesizeCommander(from, base, commanderId, now);

describe("synthesizing a commander", () => {
    it("pays its items and unlocks it", () => {
        const base = synthesize(baseWith({ fragment: 5 }, "beetle"));

        expect(base.items).toEqual({ fragment: 2 });
        expect(base.commanders).toEqual([
            { commanderId: "beetle", unlockedAt: t0, ...newOne },
            { commanderId: "warden", unlockedAt: now, ...newOne },
        ]);
    });

    it("is refused when the base can't have it, or can't pay", () => {
        const rich = { fragment: 9 };

        expect(code(() => synthesize(baseWith({ fragment: 2 })))).toBe("INSUFFICIENT_ITEMS");
        expect(code(() => synthesize(baseWith(rich, "warden")))).toBe("ALREADY_UNLOCKED");
        expect(code(() => synthesize(baseWith(rich), "beetle"))).toBe("NOT_SYNTHESIZABLE");
        expect(code(() => synthesize(baseWith(rich), "relic"))).toBe("UNKNOWN_COMMANDER");
        expect(code(() => synthesize(baseWith(rich), "warden", retiredPack))).toBe("RETIRED");
    });
});
