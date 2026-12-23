import { expect, it } from "vitest";

import {
    baseEffectPercent,
    baseModifiers,
    foundBase,
    grantsAt,
    parseContentPack,
    publicVip,
    purchaseOffer,
    questStatuses,
    useItem,
    vipStatus,
    type ContentPack,
} from "../src/index.js";

const start = new Date("2026-01-01T00:00:00Z");
const files = {
    resources: [
        { id: "food", defaultStorage: 100, starting: 50 },
        { id: "gems", premium: true, starting: 50 },
    ],
    buildings: [],
    items: [{ id: "vip-token", effect: { type: "vipPoints", amount: 6 } }],
    vip: { levels: [{ points: 0 }, { points: 5 }, { points: 10 }] },
};

const found = (pack: ContentPack) =>
    foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, start);

it("uses stacked VIP items, retains points above max, and records one level-up and quest fact", () => {
    const pack = parseContentPack({
        ...files,
        quests: {
            quests: [
                {
                    id: "vip-level",
                    reset: "none",
                    steps: [
                        {
                            count: { on: "vip.levelUp", where: { level: { min: 1 } }, points: 1 },
                            target: 1,
                            reward: { resources: { food: 1 } },
                        },
                    ],
                },
            ],
        },
    });
    const base = found(pack);
    expect(base.vipPoints).toBe(0);

    const levelled = useItem(pack, { ...base, items: { "vip-token": 3 } }, "vip-token", start, {
        count: 2,
    }).base;
    expect(levelled.vipPoints).toBe(12);
    expect(levelled.items).toEqual({ "vip-token": 1 });
    expect(levelled.reports).toMatchObject([
        { type: "vip.levelUp", at: start, payload: { previousLevel: 0, level: 2, points: 12 } },
    ]);
    expect(questStatuses(pack, levelled, start)[0].steps[0]).toMatchObject({
        points: 1,
        reached: true,
    });

    const maxed = useItem(pack, levelled, "vip-token", start).base;
    expect(maxed.vipPoints).toBe(18);
    expect(maxed.reports).toEqual(levelled.reports);
    expect(questStatuses(pack, maxed, start)[0].steps[0].points).toBe(1);
});

it("rejects nonpositive or fractional item awards and VIP items without a ladder", () => {
    expect(() => parseContentPack({ ...files, vip: undefined })).toThrow(/vip\.json/);
    for (const amount of [-1, 0, 1.5]) {
        const items = [{ id: "vip-token", effect: { type: "vipPoints", amount } }];
        expect(() => parseContentPack({ ...files, items })).toThrow(/amount/);
    }
});

it("replaces VIP bonuses at every level while keeping and stacking role bonuses", () => {
    const effects = ["load", "gatherSpeed", "transferTax", "transferSpeed", "scoutSpeed"] as const;
    const role = {
        id: "runner",
        grants: { marches: 2 },
        modifiers: [{ stat: "def", percent: 10 }],
        effects: effects.map((type) => ({ type, percent: 11 })),
    };
    const pack = parseContentPack({
        ...files,
        roles: [role],
        vip: {
            levels: [
                { points: 0, grants: { trainingQueues: 1 } },
                {
                    points: 5,
                    grants: { marches: 5 },
                    modifiers: [{ stat: "atk", percent: 20 }],
                    effects: effects.map((type) => ({ type, percent: 23 })),
                },
                {
                    points: 10,
                    grants: { marches: 3 },
                    modifiers: [{ stat: "hp", percent: 30 }],
                    effects: [{ type: "load", percent: 7 }],
                },
            ],
        },
    });
    const starter = { ...found(pack), role: role.id, items: { "vip-token": 2 } };
    expect(grantsAt(pack, starter, start)).toMatchObject({ marches: 3, trainingQueues: 2 });

    const first = useItem(pack, starter, "vip-token", start).base;
    expect(grantsAt(pack, first, start)).toMatchObject({ marches: 8, trainingQueues: 1 });
    expect(baseModifiers(pack, first, start)).toEqual([
        ...role.modifiers,
        { stat: "atk", percent: 20 },
    ]);
    expect(effects.map((type) => baseEffectPercent(pack, first, type))).toEqual([
        34, 34, 34, 34, 34,
    ]);

    const second = useItem(pack, first, "vip-token", start).base;
    expect(grantsAt(pack, second, start)).toMatchObject({ marches: 6, trainingQueues: 1 });
    expect(baseModifiers(pack, second, start)).toEqual([
        ...role.modifiers,
        { stat: "hp", percent: 30 },
    ]);
    expect(effects.map((type) => baseEffectPercent(pack, second, type))).toEqual([
        18, 11, 11, 11, 11,
    ]);

    const expanded = parseContentPack({
        ...files,
        vip: { levels: [...pack.vip!.levels, { points: 11 }] },
    });
    expect(vipStatus(expanded, second)).toMatchObject({ level: 3, current: { points: 11 } });
});

it("scores configured premium spend only on successful store purchases", () => {
    const store = [
        {
            id: "premium",
            currency: "gems",
            price: 3,
            limit: 1,
            reward: { items: { "vip-token": 1 } },
        },
        { id: "ordinary", currency: "food", price: 3, reward: { items: { "vip-token": 1 } } },
        { id: "unaffordable", currency: "gems", price: 100, reward: { items: { "vip-token": 1 } } },
    ];
    const noRate = parseContentPack({ ...files, store });
    expect(purchaseOffer(noRate, found(noRate), "premium", start).vipPoints).toBe(0);

    const pack = parseContentPack({
        ...files,
        store,
        vip: { ...files.vip, pointsPerPremiumSpent: { gems: 2 } },
    });
    const ordinary = purchaseOffer(pack, found(pack), "ordinary", start);
    expect(ordinary.vipPoints).toBe(0);
    const purchased = purchaseOffer(pack, ordinary, "premium", start);
    expect(purchased).toMatchObject({
        vipPoints: 6,
        items: { "vip-token": 2 },
        resources: { gems: 47 },
    });
    expect(purchased.reports.slice(-2)).toMatchObject([
        { type: "store.purchased" },
        { type: "vip.levelUp", payload: { level: 1, points: 6 } },
    ]);
    expect(() => purchaseOffer(pack, purchased, "premium", start)).toThrow(
        expect.objectContaining({ code: "PURCHASE_LIMIT_REACHED" })
    );
    expect(() => purchaseOffer(pack, purchased, "unaffordable", start)).toThrow(
        expect.objectContaining({ code: "INSUFFICIENT_RESOURCES" })
    );
    expect(purchased.vipPoints).toBe(6);
});

const shownToOthers = (pack: object, vipPoints: number) =>
    publicVip(parseContentPack(pack), { vipPoints });

it("shows others the level by the pack's ladder, only when the pack makes it public", () => {
    const { resources, buildings, vip } = files;
    const privatePacks = [
        { resources, buildings },
        files,
        { ...files, vip: { ...vip, public: false } },
    ];
    for (const pack of privatePacks) {
        expect(shownToOthers(pack, 12)).toStrictEqual({});
    }

    const publicPack = { ...files, vip: { ...vip, public: true } };
    expect([0, 4, 5, 9, 10, 99].map((points) => shownToOthers(publicPack, points))).toStrictEqual(
        [0, 0, 1, 1, 2, 2].map((vipLevel) => ({ vipLevel }))
    );
});
