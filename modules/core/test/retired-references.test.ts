import { describe, expect, it } from "vitest";

import { ContentPackSchema, findRetiredReferences, parseContentPack } from "../src/index.js";

const relic = { buildingId: "relic", level: 1 };
const lore = { researchId: "lost-lore", level: 1 };
const chest = { items: { "old-chest": 1 } };
const old = { resources: { old: 1 } };

/** A pack where every place that can name a retired entry names one: `old`, `relic`, ... */
const everyPath = {
    resources: [
        { id: "gold", starting: 100, defaultStorage: 1000 },
        { id: "old", starting: 5, defaultStorage: 100, retired: true },
    ],
    buildings: [
        {
            id: "hall",
            startingLevel: 1,
            levels: [
                { buildSeconds: 0 },
                {
                    buildSeconds: 1,
                    cost: { old: 1 },
                    itemCost: { "old-chest": 1 },
                    productionPerHour: { old: 1 },
                    consumptionPerHour: { old: 1 },
                    requires: [lore],
                },
            ],
            slots: [{ requires: [] }, { requires: [relic] }],
        },
        { id: "relic", levels: [{ buildSeconds: 1 }], retired: true },
    ],
    units: [
        {
            id: "grunt",
            trainCost: { old: 1 },
            itemCost: { "old-chest": 1 },
            trainSeconds: 1,
            trainedIn: "relic",
            requires: [lore],
            stats: { hp: 1, atk: 1 },
        },
    ],
    research: [
        { id: "lost-lore", levels: [{ researchSeconds: 1 }], retired: true },
        {
            id: "study",
            levels: [
                {
                    researchSeconds: 1,
                    cost: { old: 1 },
                    itemCost: { "old-chest": 1 },
                    requires: [relic],
                },
            ],
        },
    ],
    items: [
        { id: "old-chest", effect: { type: "speedup", seconds: 1, queue: "any" }, retired: true },
        { id: "crate", effect: { type: "resources", amounts: { old: 5 } } },
        { id: "box", effect: { type: "drop", drop: "loot" } },
        { id: "relic-call", effect: { type: "unlock", commander: "old-warden" } },
    ],
    drops: [
        { id: "loot", entries: [{ id: "e1", weight: 1, reward: chest }] },
        // No item rolls on it, so it grants nothing.
        { id: "spare", entries: [{ id: "e1", weight: 1, reward: chest }] },
    ],
    commanders: [
        {
            id: "warden",
            slots: ["leader"],
            synthesize: { itemCost: chest.items },
            duplicateItems: chest.items,
            levels: [{ xp: 0 }, { xp: 1 }],
            stars: [{ maxLevel: 1 }, { itemCost: chest.items, cost: old.resources, maxLevel: 2 }],
        },
        { id: "old-warden", slots: ["leader"], retired: true },
    ],
    vip: { levels: [{ points: 0 }, { points: 10, dailyReward: chest }] },
    signIn: { days: [{ reward: old }] },
    base: {
        scoutCost: { old: 1 },
        beginnerProtection: { seconds: 1, untilBuilding: relic },
        allianceRanks: [{ id: "r1", reward: { intervalSeconds: 60, ...chest } }],
        allianceTitles: [{ id: "t1", seats: 1, reward: { intervalSeconds: 60, ...old } }],
        allianceRewardExpirySeconds: 60,
        allianceTag: { minLength: 2, maxLength: 4, changeCost: old },
    },
    profile: { avatars: [{ id: "default", default: true }], renameCost: chest },
    map: {
        width: 10,
        height: 10,
        secondsPerTile: 1,
        nodes: [
            {
                id: "n1",
                resource: "old",
                amount: 10,
                ratePerHour: 1,
                x: 0,
                y: 0,
                respawnSeconds: 0,
            },
        ],
    },
    encounters: [
        {
            id: "camp",
            levels: [{ army: { grunt: 1 }, reward: { old: 1 }, ...chest, rallyReward: old }],
        },
    ],
    events: [
        {
            id: "rush",
            durationSeconds: 60,
            requires: [relic],
            rules: [{ on: "purchase.made", points: 1 }],
            tiers: [{ points: 1, reward: chest }],
            allianceTiers: [{ points: 1, reward: old }],
            rankRewards: {
                personal: [{ from: 1, to: 1, reward: old }],
                alliance: [{ from: 1, to: 1, reward: chest }],
            },
        },
    ],
    quests: {
        quests: [
            {
                id: "first",
                reset: "none",
                steps: [{ reach: [{ buildingId: "hall", level: 1 }], reward: old }],
                retired: true,
            },
            {
                id: "next",
                reset: "none",
                after: "first",
                requires: [lore],
                steps: [{ reach: [relic], reward: chest }],
            },
        ],
    },
    store: [
        {
            id: "swap",
            currency: "old-chest",
            price: 1,
            reward: old,
            requires: { levels: [relic] },
        },
    ],
    products: [{ id: "pack", reward: chest, requires: { levels: [lore] } }],
    chat: { world: { requires: { levels: [relic] } } },
};

const lines = (files: object) =>
    findRetiredReferences(ContentPackSchema.parse(files)).map(
        ({ from, retired }) => `${from} → ${retired}`
    );

const unretire = <T extends object>(entries: Array<T>) =>
    entries.map((entry) => ({ ...entry, retired: false }));

const withRequires = (requires: Array<object>) => ({
    ...everyPath,
    resources: [{ id: "gold", defaultStorage: 1000 }],
    buildings: [
        { id: "hall", levels: [{ buildSeconds: 1 }] },
        { id: "relic", levels: [{ buildSeconds: 1 }], retired: true },
        { id: "ruin", levels: [{ buildSeconds: 1 }], retired: true },
    ],
    units: [],
    research: [],
    items: [],
    drops: [],
    commanders: [],
    vip: undefined,
    signIn: undefined,
    base: {},
    profile: undefined,
    map: undefined,
    encounters: [],
    events: [],
    store: [],
    products: [],
    chat: undefined,
    quests: {
        quests: [
            {
                id: "q",
                reset: "none",
                requires,
                steps: [
                    {
                        reach: [{ buildingId: "hall", level: 1 }],
                        reward: { resources: { gold: 1 } },
                    },
                ],
            },
        ],
    },
});

describe("live content that depends on retired content", () => {
    it("is found on every path, in pack order", () => {
        expect(lines(everyPath)).toEqual([
            "resources.old.starting → resources.old",
            "buildings.hall.levels[1].cost → resources.old",
            "buildings.hall.levels[1].itemCost → items.old-chest",
            "buildings.hall.levels[1].productionPerHour → resources.old",
            "buildings.hall.levels[1].consumptionPerHour → resources.old",
            "buildings.hall.levels[1].requires[0] → research.lost-lore",
            "buildings.hall.slots[1].requires[0] → buildings.relic",
            "units.grunt.trainCost → resources.old",
            "units.grunt.itemCost → items.old-chest",
            "units.grunt.trainedIn → buildings.relic",
            "units.grunt.requires[0] → research.lost-lore",
            "research.study.levels[0].cost → resources.old",
            "research.study.levels[0].itemCost → items.old-chest",
            "research.study.levels[0].requires[0] → buildings.relic",
            "items.crate.effect.amounts → resources.old",
            "items.relic-call.effect.commander → commanders.old-warden",
            "drops.loot.entries.e1.reward.items → items.old-chest",
            "commanders.warden.synthesize.itemCost → items.old-chest",
            "commanders.warden.duplicateItems → items.old-chest",
            "commanders.warden.stars[1].cost → resources.old",
            "commanders.warden.stars[1].itemCost → items.old-chest",
            "vip.levels[1].dailyReward.items → items.old-chest",
            "signIn.days[0].reward.resources → resources.old",
            "base.scoutCost → resources.old",
            "base.beginnerProtection.untilBuilding → buildings.relic",
            "base.allianceRanks.r1.reward.items → items.old-chest",
            "base.allianceTitles.t1.reward.resources → resources.old",
            "base.allianceTag.changeCost.resources → resources.old",
            "profile.renameCost.items → items.old-chest",
            "map.nodes.n1.resource → resources.old",
            "encounters.camp.levels[0].reward → resources.old",
            "encounters.camp.levels[0].items → items.old-chest",
            "encounters.camp.levels[0].rallyReward.resources → resources.old",
            "events.rush.requires[0] → buildings.relic",
            "events.rush.tiers[0].reward.items → items.old-chest",
            "events.rush.allianceTiers[0].reward.resources → resources.old",
            "events.rush.rankRewards.personal[0].reward.resources → resources.old",
            "events.rush.rankRewards.alliance[0].reward.items → items.old-chest",
            "quests.next.requires[0] → research.lost-lore",
            "quests.next.after → quests.first",
            "quests.next.steps[0].reach[0] → buildings.relic",
            "quests.next.steps[0].reward.items → items.old-chest",
            "store.swap.currency → items.old-chest",
            "store.swap.reward.resources → resources.old",
            "store.swap.requires.levels[0] → buildings.relic",
            "products.pack.reward.items → items.old-chest",
            "products.pack.requires.levels[0] → research.lost-lore",
            "chat.world.requires.levels[0] → buildings.relic",
        ]);
    });

    it("stops the boot with PACK_RETIRED_REFERENCE, naming each place", () => {
        expect(() => parseContentPack(everyPath)).toThrow(
            expect.objectContaining({
                code: "PACK_RETIRED_REFERENCE",
                message: expect.stringContaining(
                    "units.grunt.trainedIn → buildings.relic\nunits.grunt.requires[0] → research.lost-lore"
                ),
            })
        );
    });

    it("finds nothing once the same ids are live", () => {
        expect(
            lines({
                ...everyPath,
                resources: unretire(everyPath.resources),
                buildings: unretire(everyPath.buildings),
                research: unretire(everyPath.research),
                items: unretire(everyPath.items),
                commanders: unretire(everyPath.commanders),
                quests: { quests: unretire(everyPath.quests.quests) },
            })
        ).toEqual([]);
    });

    it("lets retired entries name retired entries", () => {
        const pack = parseContentPack({
            resources: [
                { id: "gold", defaultStorage: 1000 },
                { id: "old", defaultStorage: 100, retired: true },
            ],
            buildings: [
                { id: "hall", levels: [{ buildSeconds: 1 }] },
                {
                    id: "relic",
                    levels: [{ buildSeconds: 1, cost: { old: 1 }, productionPerHour: { old: 1 } }],
                    retired: true,
                },
            ],
            units: [
                {
                    id: "grunt",
                    trainCost: { old: 1 },
                    trainSeconds: 1,
                    trainedIn: "relic",
                    retired: true,
                },
            ],
            items: [
                {
                    id: "old-chest",
                    effect: { type: "resources", amounts: { old: 1 } },
                    retired: true,
                },
                { id: "old-box", effect: { type: "drop", drop: "loot" }, retired: true },
                { id: "old-call", effect: { type: "unlock", commander: "warden" }, retired: true },
            ],
            drops: [{ id: "loot", entries: [{ id: "e1", weight: 1, reward: chest }] }],
            commanders: [
                {
                    id: "warden",
                    slots: ["leader"],
                    synthesize: { itemCost: chest.items },
                    duplicateItems: chest.items,
                    levels: [{ xp: 0 }, { xp: 1 }],
                    stars: [
                        { maxLevel: 1 },
                        { itemCost: chest.items, cost: old.resources, maxLevel: 2 },
                    ],
                    retired: true,
                },
            ],
            quests: {
                quests: [
                    {
                        id: "first",
                        reset: "none",
                        steps: [{ reach: [relic], reward: old }],
                        retired: true,
                    },
                    {
                        id: "next",
                        reset: "none",
                        after: "first",
                        steps: [{ reach: [relic], reward: chest }],
                        retired: true,
                    },
                ],
            },
            store: [{ id: "swap", currency: "old", price: 1, reward: chest, retired: true }],
            products: [{ id: "pack", reward: chest, retired: true }],
            events: [
                {
                    id: "rush",
                    durationSeconds: 60,
                    requires: [relic],
                    rules: [{ on: "purchase.made", points: 1 }],
                    tiers: [{ points: 1, reward: old }],
                    retired: true,
                },
            ],
        });

        expect(pack.units[0].retired).toBe(true);
    });

    it("counts an anyOf only when every option is retired", () => {
        expect(lines(withRequires([{ anyOf: [relic, { buildingId: "hall", level: 1 }] }]))).toEqual(
            []
        );
        expect(lines(withRequires([{ anyOf: [relic, { buildingId: "ruin", level: 1 }] }]))).toEqual(
            [
                "quests.q.requires[0].anyOf[0] → buildings.relic",
                "quests.q.requires[0].anyOf[1] → buildings.ruin",
            ]
        );
    });

    it("counts a retired building that new bases would start with", () => {
        expect(
            lines({
                resources: [{ id: "gold", defaultStorage: 1000 }],
                buildings: [
                    { id: "relic", startingLevel: 1, levels: [{ buildSeconds: 1 }], retired: true },
                ],
            })
        ).toEqual(["buildings.relic.startingLevel → buildings.relic"]);
    });

    it("counts a live quest that counts only retired ids, which strands the quests after it", () => {
        const recruit = { id: "recruit", trainSeconds: 1, trainedIn: "hall", retired: true };
        const soldier = { id: "soldier", trainSeconds: 1, trainedIn: "hall" };
        const chain = (unitId: unknown) => ({
            resources: [{ id: "gold", defaultStorage: 1000 }],
            buildings: [{ id: "hall", levels: [{ buildSeconds: 1 }] }],
            units: [recruit, soldier],
            quests: {
                quests: [
                    {
                        id: "tutorial-1",
                        reset: "none",
                        steps: [
                            {
                                count: { on: "unit.trained", where: { unitId }, points: 1 },
                                target: 1,
                                reward: { resources: { gold: 1 } },
                            },
                        ],
                    },
                    {
                        id: "tutorial-2",
                        reset: "none",
                        after: "tutorial-1",
                        steps: [
                            {
                                reach: [{ buildingId: "hall", level: 1 }],
                                reward: { resources: { gold: 1 } },
                            },
                        ],
                    },
                ],
            },
        });

        expect(lines(chain("recruit"))).toEqual([
            "quests.tutorial-1.steps[0].count.where.unitId → units.recruit",
        ]);
        expect(lines(chain(["recruit", "soldier"]))).toEqual([]);
        expect(() => parseContentPack(chain(["recruit"]))).toThrow(
            expect.objectContaining({ code: "PACK_RETIRED_REFERENCE" })
        );
    });
});
