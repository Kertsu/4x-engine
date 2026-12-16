import { describe, expect, it } from "vitest";

import {
    claimEventTier,
    claimQuestStep,
    clawBackReceipt,
    emptyProgress,
    foundColony,
    getProduct,
    grantReceipt,
    parseContentPack,
    recordReceiptVoid,
    retractReceipt,
    scoreFact,
    type Colony,
} from "../src/index.js";

const files = {
    resources: [
        { id: "alpha", defaultStorage: 100 },
        { id: "premium", premium: true },
    ],
    buildings: [],
    items: [{ id: "crate", effect: { type: "resources", amounts: { alpha: 10 } } }],
};
const product = {
    id: "starter.pack",
    reward: { resources: { alpha: 50, premium: 500 }, items: { crate: 2 } },
};
const parseProducts = (products: unknown) => parseContentPack({ ...files, products });

describe("receipt products", () => {
    it("loads optional store product ids and their rewards", () => {
        expect(parseContentPack({ ...files, products: [product] }).products).toEqual([product]);
        expect(parseContentPack(files).products).toEqual([]);
    });

    it("rejects duplicate products and invalid rewards at boot", () => {
        expect(() => parseProducts([product, product])).toThrow(/duplicate product/);
        expect(() =>
            parseProducts([{ ...product, reward: { resources: { unknown: 1 } } }])
        ).toThrow(/unknown resource "unknown"/);
        expect(() => parseProducts([{ ...product, reward: { items: { unknown: 1 } } }])).toThrow(
            /unknown item "unknown"/
        );
        expect(() => parseProducts([{ ...product, reward: { items: { crate: 0 } } }])).toThrow();
        expect(() => parseProducts([{ ...product, reward: {} }])).toThrow(/must grant/);
    });

    it("validates advisory limits and prerequisite references at boot", () => {
        expect(() => parseProducts([{ ...product, limit: 0 }])).toThrow(/limit/);
        expect(() => parseProducts([{ ...product, requires: { vipLevel: 1 } }])).toThrow(
            /configured VIP level/
        );
        expect(() =>
            parseProducts([
                { ...product, requires: { levels: [{ researchId: "missing", level: 1 }] } },
            ])
        ).toThrow(/unknown research "missing"/);
    });
});

const receiptRule = {
    on: "receipt.granted",
    where: { provider: "fake", productId: product.id, "amounts.alpha": { max: 25 } },
    points: { per: "amounts.premium", each: 100, points: 2 },
};
const event = { id: "purchase-event", durationSeconds: 60, rules: [receiptRule] };

describe("receipt scoring", () => {
    it("filters provider, product and actual resource credits and counts a named amount", () => {
        const { events } = parseContentPack({ ...files, events: [event] });
        const fact = {
            kind: "receipt.granted",
            occurredAt: new Date("2026-01-02T00:00:00Z"),
            allianceId: null,
            groupId: null,
            attributes: {
                provider: "fake",
                productId: product.id,
                amounts: { alpha: 20, premium: 500 },
            },
        };

        expect(scoreFact(events[0], fact)).toBe(10);
        expect(
            scoreFact(events[0], { ...fact, attributes: { ...fact.attributes, amounts: {} } })
        ).toBe(0);
        expect(
            scoreFact(events[0], { ...fact, attributes: { ...fact.attributes, provider: "other" } })
        ).toBe(0);
        expect(() =>
            parseContentPack({
                ...files,
                events: [
                    {
                        ...event,
                        rules: [{ ...receiptRule, points: { per: "amounts.unknown", points: 1 } }],
                    },
                ],
            })
        ).toThrow(/per must name a number attribute/);
    });
});

describe("granting a verified product", () => {
    it("pays debt before caps and counts only spendable receipt credits", () => {
        const now = new Date("2026-01-02T00:00:00Z");
        const pack = parseContentPack({ ...files, products: [product] });
        const settled = {
            ...foundColony(pack, { id: "colony", accountId: "account" }, now),
            debt: { alpha: 10, premium: 600 },
        };

        const { colony, grant } = grantReceipt(
            pack,
            settled,
            getProduct(pack, product.id),
            "fake",
            now
        );

        expect(colony.debt).toEqual({ premium: 100 });
        expect(grant.amounts).toEqual({ alpha: 40, premium: 0 });
        expect(grant.debtPaid).toEqual({ alpha: 10, premium: 500 });
        expect(colony.items).toEqual({ crate: 2 });
    });

    it("credits capped resources and records only this grant's window and quest deltas", () => {
        const now = new Date("2026-01-02T00:00:00Z");
        const startsAt = new Date("2026-01-01T23:59:30Z");
        const endsAt = new Date("2026-01-02T00:00:30Z");
        const count = (points: typeof receiptRule.points | number) => ({
            count: { ...receiptRule, points },
            target: 100,
            reward: { items: { crate: 1 } },
        });
        const pack = parseContentPack({
            ...files,
            products: [product],
            events: [{ ...event, scopes: { alliance: 2, group: 0.5 } }],
            quests: {
                quests: [
                    { id: "daily", reset: "daily", steps: [count(receiptRule.points), count(1)] },
                ],
            },
        });
        const window = {
            id: "active",
            templateId: event.id,
            startsAt,
            endsAt,
            createdAt: startsAt,
        };
        const currentQuest = {
            questId: "daily",
            periodStart: now,
            periodEnd: new Date("2026-01-03T00:00:00Z"),
            points: { 0: 3, 1: 1 },
            claimedSteps: [],
            stepCredits: {},
            completedAt: null,
        };
        const previousQuest = {
            ...currentQuest,
            periodStart: new Date("2026-01-01T00:00:00Z"),
            periodEnd: now,
            points: { 0: 7 },
        };
        const settled = {
            ...foundColony(pack, { id: "colony", accountId: "account" }, now),
            resources: { alpha: 80, premium: 10 },
            items: { crate: 1 },
            memberships: [
                { colonyId: "colony", allianceId: "alliance", joinedAt: startsAt, leftAt: null },
            ],
            groups: [{ groupId: "group", joinedAt: startsAt, leftAt: null }],
            events: [
                { ...emptyProgress(window), points: 9, alliancePoints: { alliance: 4, old: 7 } },
                emptyProgress({ ...window, id: "overlap" }),
                emptyProgress({ ...window, id: "ended", endsAt: now }),
            ],
            questProgress: [previousQuest, currentQuest],
        };

        const { colony, grant } = grantReceipt(
            pack,
            settled,
            getProduct(pack, product.id),
            "fake",
            now
        );

        expect(colony.resources).toEqual({ alpha: 100, premium: 510 });
        expect(colony.items).toEqual({ crate: 3 });
        expect(colony.events[0]).toMatchObject({
            points: 19,
            alliancePoints: { alliance: 24, old: 7 },
            groupPoints: { group: 5 },
        });
        expect(colony.questProgress).toEqual([
            previousQuest,
            { ...currentQuest, points: { 0: 13, 1: 2 } },
        ]);
        const scores = {
            personalPoints: 10,
            alliance: { id: "alliance", points: 20 },
            group: { id: "group", points: 5 },
        };
        expect(grant).toEqual({
            amounts: { alpha: 20, premium: 500 },
            debtPaid: {},
            items: { crate: 2 },
            eventPoints: [
                { windowId: "active", ...scores },
                { windowId: "overlap", ...scores },
            ],
            questProgress: [{ questId: "daily", periodStart: now, points: { 0: 10, 1: 1 } }],
        });
    });
});

it("recovers the saved grant including debt paid, without a pack or negative balances", () => {
    const now = new Date("2026-01-02T00:00:00Z");
    const pack = parseContentPack(files);
    const settled = {
        ...foundColony(pack, { id: "colony", accountId: "account" }, now),
        resources: { alpha: 30, premium: 0 },
        debt: { premium: 20 },
        items: { crate: 1 },
    };

    const recovered = clawBackReceipt(settled, {
        amounts: { alpha: 20, premium: 60 },
        debtPaid: { premium: 40, retired: 5 },
        items: { crate: 3 },
    });

    expect(recovered.colony.resources).toEqual({ alpha: 10, premium: 0 });
    expect(recovered.colony.debt).toEqual({ premium: 120, retired: 5 });
    expect(recovered.colony.items).toEqual({});
    expect(recovered.unrecoveredItems).toEqual({ crate: 2 });
});

it("retracts only saved contributions to mutable scores and recovers lost claims", () => {
    const grantedAt = new Date("2026-01-01T23:59:00Z");
    const joinedAt = new Date("2026-01-01T23:58:00Z");
    const at = new Date("2026-01-02T00:00:00Z");
    const count = { on: "receipt.granted", points: 5 };
    const pack = parseContentPack({
        ...files,
        products: [product],
        events: [
            {
                id: "spending",
                durationSeconds: 300,
                rules: [
                    count,
                    {
                        on: "receipt.voided",
                        where: { productId: product.id },
                        points: 7,
                        scopes: { alliance: 0, group: 0 },
                    },
                ],
                scopes: { alliance: 2, group: 3 },
                tiers: [
                    { points: 5, reward: { resources: { premium: 10 } } },
                    { points: 10, reward: { resources: { premium: 40 } } },
                ],
            },
        ],
        quests: {
            quests: [
                {
                    id: "permanent",
                    reset: "none",
                    steps: [{ count, target: 10, reward: { resources: { premium: 70 } } }],
                },
                {
                    id: "daily",
                    reset: "daily",
                    steps: [{ count, target: 5, reward: { items: { crate: 1 } } }],
                },
            ],
        },
    });
    const window = {
        id: "live",
        templateId: "spending",
        createdAt: grantedAt,
        startsAt: grantedAt,
        endsAt: new Date("2026-01-02T00:05:00Z"),
    };
    const settled = {
        ...foundColony(pack, { id: "colony", accountId: "account" }, grantedAt),
        events: [emptyProgress(window), emptyProgress({ ...window, id: "frozen", endsAt: at })],
        memberships: [{ colonyId: "colony", allianceId: "old", joinedAt, leftAt: null }],
        groups: [{ groupId: "old-group", joinedAt, leftAt: null }],
    };
    const buy = (colony: Colony) =>
        grantReceipt(pack, colony, getProduct(pack, product.id), "fake", grantedAt);
    const original = buy(settled);
    const twoGrants = buy(original.colony).colony;
    const low = claimEventTier(pack, twoGrants, window, 0, grantedAt).colony;
    const high = claimEventTier(pack, low, window, 1, grantedAt).colony;
    const paid = claimQuestStep(pack, high, "permanent", 0, grantedAt).colony;

    const { colony } = retractReceipt(paid, original.grant, {
        at,
        unfinalizedEventPoints: original.grant.eventPoints.filter(
            ({ windowId }) => windowId === window.id
        ),
    });

    expect(colony.resources.premium).toBe(510);
    expect(colony.events[0]).toMatchObject({
        points: 5,
        alliancePoints: { old: 10 },
        groupPoints: { "old-group": 15 },
        claims: [{ tier: 0 }],
    });
    expect(colony.events[1]).toEqual(paid.events[1]);
    expect(colony.questProgress.find(({ questId }) => questId === "permanent")).toMatchObject({
        points: { 0: 5 },
        claimedSteps: [],
        completedAt: grantedAt,
    });
    expect(colony.questProgress.find(({ questId }) => questId === "daily")).toMatchObject({
        points: { 0: 10 },
    });
    expect(recordReceiptVoid(pack, colony, product.id, at).events[0].points).toBe(12);
});
