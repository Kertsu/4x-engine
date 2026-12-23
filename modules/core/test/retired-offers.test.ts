import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    applyRetiredTimes,
    claimQuestStep,
    foundBase,
    getProduct,
    getReservableProduct,
    grantReceipt,
    parseContentPack,
    productsOf,
    purchaseOffer,
    questStatuses,
    settle,
    storeOf,
    type Base,
    type ContentPack,
} from "../src/index.js";

const directory = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string): unknown => JSON.parse(readFileSync(new URL(file, directory), "utf8"));

const deal = (id: string) => ({
    id,
    currency: "alpha",
    price: 10,
    reward: { resources: { beta: 5 } },
});
const product = (id: string) => ({ id, reward: { items: { "crate-alpha": 2 } } });
const trained = {
    on: "unit.trained",
    where: { unitId: "unit-a" },
    points: { per: "count", points: 1 },
};
const quest = (id: string, target: number) => ({
    id,
    reset: "none",
    steps: [{ count: trained, target, reward: { resources: { beta: 1 } } }],
});

/** One live and one retirable entry of each kind; `retire` retires the second. */
const packWith = (retire: boolean): ContentPack => {
    const retired = retire ? { retired: true } : {};
    return parseContentPack({
        resources: load("resources.json"),
        buildings: load("buildings.json"),
        units: load("units.json"),
        items: load("items.json"),
        store: [deal("deal"), { ...deal("old-deal"), ...retired }],
        products: [product("pack"), { ...product("old-pack"), ...retired }],
        quests: {
            quests: [
                quest("live", 1),
                { ...quest("reached", 1), ...retired },
                { ...quest("far", 9), ...retired },
            ],
        },
    });
};
const t0 = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);

const before = packWith(false);
/** The patch that retires them went live at 100 s. */
const after = packWith(true);
applyRetiredTimes(after, { "quests.reached": at(100), "quests.far": at(100) });
const training = (count: number, endsAt: Date) => ({
    id: `train-${endsAt.getTime()}`,
    unitId: "unit-a",
    count,
    startedAt: t0,
    endsAt,
});
const found = (pack: ContentPack): Base => ({
    ...foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, t0),
    resources: { alpha: 500, beta: 0 },
});
const ids = (entries: Array<{ id: string }>) => entries.map(({ id }) => id);

describe("a retired store offer", () => {
    it("is left out of the store and can't be bought", () => {
        const base = found(after);

        expect(ids(storeOf(before, base, t0))).toEqual(["deal", "old-deal"]);
        expect(ids(storeOf(after, base, t0))).toEqual(["deal"]);
        expect(() => purchaseOffer(after, base, "old-deal", t0)).toThrow(
            expect.objectContaining({ code: "OFFER_UNAVAILABLE" })
        );
        expect(purchaseOffer(after, base, "deal", t0).purchases).toEqual({ deal: 1 });
    });
});

describe("a retired product", () => {
    it("is left out of the catalog and can't be reserved, but a receipt for it still grants", () => {
        const base = found(after);
        const catalog = (pack: ContentPack) =>
            ids(productsOf(pack, base, new Map(), [], new Map(), t0));

        expect(catalog(before)).toEqual(["pack", "old-pack"]);
        expect(catalog(after)).toEqual(["pack"]);
        expect(() => getReservableProduct(after, "old-pack")).toThrow(
            expect.objectContaining({ code: "OFFER_UNAVAILABLE" })
        );

        const granted = grantReceipt(after, base, getProduct(after, "old-pack"), "fake", t0);
        expect(granted.base.items).toEqual({ "crate-alpha": 2 });
    });
});

describe("a retired quest", () => {
    // Two unit-a trained and saved before the patch; one trained before it but settled after it,
    // and one trained after it.
    const earned = settle(
        before,
        { ...found(before), trainingQueue: [training(2, at(60))] },
        at(60)
    );
    const later = settle(
        after,
        { ...earned, trainingQueue: [training(1, at(90)), training(1, at(120))] },
        at(120)
    );
    const shown = (base: Base) => questStatuses(after, base, at(120));

    it("counts what occurred before the patch, and is shown only while a reached step waits", () => {
        expect(
            questStatuses(before, earned, at(60)).map((status) => status.steps[0])
        ).toMatchObject([
            { points: 2, reached: true },
            { points: 2, reached: true },
            { points: 2, reached: false },
        ]);

        expect(shown(later)).toMatchObject([
            { questId: "live", steps: [{ points: 4 }] },
            {
                questId: "reached",
                retired: true,
                steps: [{ points: 3, reached: true, claimed: false }],
            },
        ]);
        expect(shown(later)[0]).not.toHaveProperty("retired");
    });

    it("lets the base claim a step it reached, then hides it", () => {
        const claim = claimQuestStep(after, later, "reached", 0, at(120));

        expect(claim.resources).toEqual({ beta: 1 });
        expect(claim.quest).toMatchObject({ retired: true, steps: [{ claimed: true }] });
        expect(ids(shown(claim.base).map((status) => ({ id: status.questId })))).toEqual(["live"]);
        expect(() => claimQuestStep(after, later, "far", 0, at(120))).toThrow(
            expect.objectContaining({ code: "STEP_NOT_REACHED" })
        );
    });
});

describe("a retired quest with a reach step", () => {
    const storehouse = { buildingId: "storehouse", level: 1 };
    const pack = parseContentPack({
        resources: load("resources.json"),
        buildings: load("buildings.json"),
        quests: {
            quests: [
                {
                    id: "build",
                    reset: "daily",
                    steps: [{ reach: [storehouse], reward: { resources: { beta: 1 } } }],
                    retired: true,
                },
                {
                    id: "once",
                    reset: "none",
                    steps: [{ reach: [storehouse], reward: { resources: { beta: 2 } } }],
                    retired: true,
                },
                ...[
                    { id: "early", availableFrom: at(50) },
                    { id: "same", availableFrom: at(100) },
                    { id: "launch", availableFrom: at(200) },
                ].map(({ id, availableFrom }) => ({
                    id,
                    reset: "none",
                    availableFrom: availableFrom.toISOString(),
                    steps: [{ reach: [storehouse], reward: { resources: { beta: 3 } } }],
                    retired: true,
                })),
            ],
        },
    });
    // Retired at 100 s.
    applyRetiredTimes(pack, {
        "quests.build": at(100),
        "quests.once": at(100),
        "quests.early": at(100),
        "quests.same": at(100),
        "quests.launch": at(100),
    });
    const built = { ...found(pack), buildings: { "alpha-producer": [1], storehouse: [1] } };
    const later = at(300);

    it("that never resets pays it once to a base that meets it", () => {
        expect(questStatuses(pack, built, t0)).toMatchObject([
            { questId: "once", retired: true, steps: [{ reached: true, claimed: false }] },
        ]);
        const claim = claimQuestStep(pack, built, "once", 0, t0);
        expect(claim.resources).toEqual({ beta: 2 });
        expect(questStatuses(pack, claim.base, t0)).toEqual([]);
        expect(() => claimQuestStep(pack, claim.base, "once", 0, t0)).toThrow(
            expect.objectContaining({ code: "ALREADY_CLAIMED" })
        );
    });

    it("counts only in a quest that had started before it was retired", () => {
        expect(questStatuses(pack, built, later).map(({ questId }) => questId)).toEqual([
            "once",
            "early",
        ]);
        expect(claimQuestStep(pack, built, "early", 0, later).resources).toEqual({ beta: 3 });
        for (const questId of ["same", "launch"]) {
            expect(() => claimQuestStep(pack, built, questId, 0, later)).toThrow(
                expect.objectContaining({ code: "STEP_NOT_REACHED" })
            );
        }
    });

    it("counts in no quest that a pack retired without a time", () => {
        const unactivated = { ...pack.quests.quests[1], retiredAt: undefined };
        const timeless = { ...pack, quests: { quests: [unactivated] } };
        expect(questStatuses(timeless, built, t0)).toEqual([]);
    });

    it("that resets never counts it reached, so it is neither listed, claimed nor delivered", () => {
        expect(questStatuses(pack, built, t0).map(({ questId }) => questId)).toEqual(["once"]);
        expect(() => claimQuestStep(pack, built, "build", 0, t0)).toThrow(
            expect.objectContaining({ code: "STEP_NOT_REACHED" })
        );
        const nextDay = settle(pack, built, new Date("2026-01-02T00:00:01Z"));
        expect(nextDay.resources.beta).toBe(0);
    });
});

describe("an entry both retired and not yet available", () => {
    const launch = new Date("2026-01-01T12:00:00Z");
    const pack = parseContentPack({
        resources: load("resources.json"),
        buildings: load("buildings.json"),
        units: load("units.json"),
        items: load("items.json"),
        products: [{ ...product("old-pack"), availableFrom: launch.toISOString(), retired: true }],
        quests: {
            quests: [{ ...quest("old", 1), availableFrom: launch.toISOString(), retired: true }],
        },
    });
    const base = found(pack);

    it("stays out of the lists before and after its time", () => {
        for (const now of [t0, launch]) {
            expect(productsOf(pack, base, new Map(), [], new Map(), now)).toEqual([]);
            expect(questStatuses(pack, base, now)).toEqual([]);
        }
    });

    it("refuses a reserve as retired, and a claim as not yet available, then as not reached", () => {
        expect(() => getReservableProduct(pack, "old-pack")).toThrow(
            expect.objectContaining({
                code: "OFFER_UNAVAILABLE",
                message: expect.stringContaining("retired"),
            })
        );
        expect(() => claimQuestStep(pack, base, "old", 0, t0)).toThrow(
            expect.objectContaining({ code: "QUEST_UNAVAILABLE" })
        );
        expect(() => claimQuestStep(pack, base, "old", 0, launch)).toThrow(
            expect.objectContaining({ code: "STEP_NOT_REACHED" })
        );
        const granted = grantReceipt(pack, base, getProduct(pack, "old-pack"), "fake", t0);
        expect(granted.base.items).toEqual({ "crate-alpha": 2 });
    });
});

describe("a claim on a server whose clock is behind", () => {
    const launch = new Date("2026-01-01T12:00:00Z");
    const behind = new Date(launch.getTime() - 1);
    const storehouse = { buildingId: "storehouse", level: 1 };
    const packRetiring = (retired: boolean) =>
        parseContentPack({
            resources: load("resources.json"),
            buildings: load("buildings.json"),
            quests: {
                quests: [
                    {
                        id: "launch",
                        reset: "none",
                        steps: [{ reach: [storehouse], reward: { resources: { beta: 1 } } }],
                    },
                    {
                        id: "chest",
                        reset: "none",
                        availableFrom: launch.toISOString(),
                        steps: [
                            {
                                count: { on: "quest.claimed", points: 1 },
                                target: 1,
                                reward: { resources: { beta: 1 } },
                            },
                        ],
                        ...(retired && { retired: true }),
                    },
                ],
            },
        });
    const claimedAt = (pack: ContentPack) => {
        // Another server, ahead, settled the base at the launch.
        const ready = {
            ...found(pack),
            buildings: { "alpha-producer": [1], storehouse: [1] },
            resourcesAt: launch,
        };
        const { base } = claimQuestStep(pack, ready, "launch", 0, behind);
        return base.analytics.find(({ kind }) => kind === "quest.claimed")?.occurredAt;
    };

    it("moves to the launch only for a live quest the claim would score", () => {
        expect(claimedAt(packRetiring(false))).toEqual(launch);
        expect(claimedAt(packRetiring(true))).toEqual(behind);
    });
});
