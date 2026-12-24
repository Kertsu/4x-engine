import { describe, expect, it } from "vitest";

import {
    claimEventTier,
    claimQuestStep,
    clawBackReceipt,
    DEFAULT_RESERVATION_SECONDS,
    emptyProgress,
    foundBase,
    getProduct,
    getReservableProduct,
    grantReceipt,
    latestNotices,
    parseContentPack,
    productsOf,
    recordReceiptVoid,
    requireReservable,
    reservationMatchSince,
    retractReceipt,
    scoreFact,
    type Base,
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

describe("product reservations", () => {
    const now = new Date("2026-01-02T00:00:00Z");
    const limited = { ...product, id: "limited", limit: 2, reservationSeconds: 60 };
    const gated = {
        ...product,
        id: "gated",
        requires: { levels: [{ researchId: "r", level: 1 }] },
    };
    const pack = parseContentPack({
        ...files,
        research: [{ id: "r", levels: [{ researchSeconds: 1 }] }],
        products: [product, limited, gated],
    });
    const base = foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now);
    const reservation = (productId: string, expiresAt: Date) => ({
        baseId: base.id,
        productId,
        firstReservedAt: now,
        reservedAt: now,
        expiresAt,
    });

    it("validates an optional reservation lifetime of up to 7 days that defaults to 15 minutes", () => {
        expect(DEFAULT_RESERVATION_SECONDS).toBe(900);
        expect(parseProducts([{ ...product, reservationSeconds: 1 }]).products).toEqual([
            { ...product, reservationSeconds: 1 },
        ]);
        // Up to the 7 days in which a receipt can still use a reservation.
        expect(parseProducts([{ ...product, reservationSeconds: 604_800 }]).products).toEqual([
            { ...product, reservationSeconds: 604_800 },
        ]);
        for (const reservationSeconds of [0, -5, 1.5, "60", 604_801]) {
            expect(() => parseProducts([{ ...product, reservationSeconds }])).toThrow(
                /reservationSeconds/
            );
        }
    });

    it("counts the base's active reservation toward the limit, and shows until when it holds", () => {
        const later = new Date(now.getTime() + 60_000);
        const entries = (granted: number, expiresAt: Date) =>
            productsOf(
                pack,
                base,
                new Map([["limited", granted]]),
                [reservation("limited", expiresAt)],
                new Map(),
                now
            );

        expect(entries(1, later)[1]).toMatchObject({
            id: "limited",
            reservationSeconds: 60,
            soldOut: true,
            reservedUntil: later,
        });
        expect(entries(0, later)[1]).toMatchObject({ soldOut: false, reservedUntil: later });
        // An expired reservation holds nothing, even at the moment it ends.
        expect(entries(1, now)[1]).toMatchObject({ soldOut: false, reservedUntil: null });
        expect(entries(2, now)[1]).toMatchObject({ soldOut: true, reservedUntil: null });
        expect(productsOf(pack, base, new Map(), [], new Map(), now)).toMatchObject([
            { id: product.id, reservationSeconds: 900, soldOut: false, reservedUntil: null },
            { id: "limited", soldOut: false },
            { id: "gated", locked: true, soldOut: false },
        ]);
    });

    it("refuses a reservation for unknown or locked products, and once grants fill the limit", () => {
        expect(() => getReservableProduct(pack, "missing")).toThrow(
            expect.objectContaining({ code: "NOT_FOUND" })
        );
        const gatedProduct = getReservableProduct(pack, "gated");
        expect(() => requireReservable(pack, base, gatedProduct, 0, now)).toThrow(
            expect.objectContaining({ code: "OFFER_LOCKED" })
        );
        expect(() =>
            requireReservable(pack, { ...base, research: { r: 1 } }, gatedProduct, 50, now)
        ).not.toThrow();

        const limitedProduct = getReservableProduct(pack, "limited");
        expect(() => requireReservable(pack, base, limitedProduct, 1, now)).not.toThrow();
        expect(() => requireReservable(pack, base, limitedProduct, 2, now)).toThrow(
            expect.objectContaining({ code: "PURCHASE_LIMIT_REACHED" })
        );
    });

    it("hides a product and refuses to reserve it until the instant of its availableFrom", () => {
        const startsAt = new Date("2026-01-02T12:00:00Z");
        const before = new Date(startsAt.getTime() - 1);
        const after = new Date(startsAt.getTime() + 1);
        const later = { ...product, id: "later", availableFrom: "2026-01-02T12:00:00Z" };
        const timed = parseContentPack({ ...files, products: [product, later] });
        const ids = (at: Date) =>
            productsOf(timed, base, new Map(), [], new Map(), at).map(({ id }) => id);

        expect(ids(before)).toEqual([product.id]);
        expect(ids(startsAt)).toEqual([product.id, "later"]);
        expect(ids(after)).toEqual([product.id, "later"]);
        expect(productsOf(timed, base, new Map(), [], new Map(), startsAt)[1]).toMatchObject({
            availableFrom: startsAt,
        });

        const laterProduct = getReservableProduct(timed, "later");
        expect(() => requireReservable(timed, base, laterProduct, 0, before)).toThrow(
            expect.objectContaining({ code: "OFFER_UNAVAILABLE" })
        );
        expect(() => requireReservable(timed, base, laterProduct, 0, startsAt)).not.toThrow();
        // A receipt still finds it, since the player paid.
        expect(getProduct(timed, "later")).toBe(laterProduct);
    });

    it("reads availableFrom with its zone and refuses a time without one at boot", () => {
        for (const availableFrom of ["2026-01-02T12:00:00Z", "2026-01-02T14:00:00+02:00"]) {
            expect(parseProducts([{ ...product, availableFrom }]).products[0]).toMatchObject({
                availableFrom: new Date("2026-01-02T12:00:00Z"),
            });
        }
        for (const availableFrom of ["2026-01-02T12:00:00", "2026-01-02", "2026-02-30T00:00:00Z"]) {
            expect(() => parseProducts([{ ...product, availableFrom }])).toThrow(/availableFrom/);
        }
    });

    it("lets a receipt use a reservation made up to 7 days before it arrives", () => {
        expect(reservationMatchSince(now)).toEqual(new Date("2025-12-26T00:00:00Z"));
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
            worldId: "world",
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
            ...foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now),
            debt: { alpha: 10, premium: 600 },
        };

        const { base, grant } = grantReceipt(
            pack,
            settled,
            getProduct(pack, product.id),
            "fake",
            now
        );

        expect(base.debt).toEqual({ premium: 100 });
        expect(grant.amounts).toEqual({ alpha: 40, premium: 0 });
        expect(grant.debtPaid).toEqual({ alpha: 10, premium: 500 });
        expect(base.items).toEqual({ crate: 2 });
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
            events: [{ ...event, scopes: { alliance: 2, world: 0.5 } }],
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
            worldIds: null,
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
            ...foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now),
            resources: { alpha: 80, premium: 10 },
            items: { crate: 1 },
            memberships: [
                { baseId: "base", allianceId: "alliance", joinedAt: startsAt, leftAt: null },
            ],
            homeWorldId: "world",
            events: [
                { ...emptyProgress(window), points: 9, alliancePoints: { alliance: 4, old: 7 } },
                emptyProgress({ ...window, id: "overlap" }),
                emptyProgress({ ...window, id: "ended", endsAt: now }),
            ],
            questProgress: [previousQuest, currentQuest],
        };

        const { base, grant } = grantReceipt(
            pack,
            settled,
            getProduct(pack, product.id),
            "fake",
            now
        );

        expect(base.resources).toEqual({ alpha: 100, premium: 510 });
        expect(base.items).toEqual({ crate: 3 });
        expect(base.events[0]).toMatchObject({
            points: 19,
            alliancePoints: { alliance: 24, old: 7 },
            worldPoints: { world: 5 },
        });
        expect(base.questProgress).toEqual([
            previousQuest,
            { ...currentQuest, points: { 0: 13, 1: 2 } },
        ]);
        const scores = {
            personalPoints: 10,
            alliance: { id: "alliance", points: 20 },
            world: { id: "world", points: 5 },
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
        ...foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now),
        resources: { alpha: 30, premium: 0 },
        debt: { premium: 20 },
        items: { crate: 1 },
    };

    const recovered = clawBackReceipt(settled, {
        amounts: { alpha: 20, premium: 60 },
        debtPaid: { premium: 40, retired: 5 },
        items: { crate: 3 },
    });

    expect(recovered.base.resources).toEqual({ alpha: 10, premium: 0 });
    expect(recovered.base.debt).toEqual({ premium: 120, retired: 5 });
    expect(recovered.base.items).toEqual({});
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
                        scopes: { alliance: 0, world: 0 },
                    },
                ],
                scopes: { alliance: 2, world: 3 },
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
        worldIds: null,
        startsAt: grantedAt,
        endsAt: new Date("2026-01-02T00:05:00Z"),
    };
    const settled = {
        ...foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, grantedAt),
        events: [emptyProgress(window), emptyProgress({ ...window, id: "frozen", endsAt: at })],
        memberships: [{ baseId: "base", allianceId: "old", joinedAt, leftAt: null }],
        homeWorldId: "old-world",
    };
    const buy = (base: Base) =>
        grantReceipt(pack, base, getProduct(pack, product.id), "fake", grantedAt);
    const original = buy(settled);
    const twoGrants = buy(original.base).base;
    const low = claimEventTier(pack, twoGrants, window, 0, grantedAt).base;
    const high = claimEventTier(pack, low, window, 1, grantedAt).base;
    const paid = claimQuestStep(pack, high, "permanent", 0, grantedAt).base;

    const { base } = retractReceipt(paid, original.grant, {
        at,
        unfinalizedEventPoints: original.grant.eventPoints.filter(
            ({ windowId }) => windowId === window.id
        ),
    });

    expect(base.resources.premium).toBe(510);
    expect(base.events[0]).toMatchObject({
        points: 5,
        alliancePoints: { old: 10 },
        worldPoints: { "old-world": 15 },
        claims: [{ tier: 0 }],
    });
    expect(base.events[1]).toEqual(paid.events[1]);
    expect(base.questProgress.find(({ questId }) => questId === "permanent")).toMatchObject({
        points: { 0: 5 },
        claimedSteps: [],
        completedAt: grantedAt,
    });
    expect(base.questProgress.find(({ questId }) => questId === "daily")).toMatchObject({
        points: { 0: 10 },
    });
    expect(recordReceiptVoid(pack, base, product.id, at).events[0].points).toBe(12);
});

it("counts what is missing of the purchase itself, not of the rewards it earned", () => {
    const now = new Date("2026-01-02T00:00:00Z");
    const count = { on: "receipt.granted", points: 5 };
    const pack = parseContentPack({
        ...files,
        products: [product],
        quests: {
            quests: [
                {
                    id: "permanent",
                    reset: "none",
                    steps: [{ count, target: 5, reward: { items: { crate: 1 } } }],
                },
            ],
        },
    });
    const founded = foundBase(
        pack,
        { id: "base", accountId: "account", homeWorldId: "world" },
        now
    );
    const granted = grantReceipt(pack, founded, getProduct(pack, product.id), "fake", now);
    const { base: paid } = claimQuestStep(pack, granted.base, "permanent", 0, now);
    expect(paid.items).toEqual({ crate: 3 });
    const retract = (crates: number) =>
        retractReceipt({ ...paid, items: { crate: crates } }, granted.grant, {
            at: now,
            unfinalizedEventPoints: [],
        }).unrecoveredItems;

    expect(retract(2)).toEqual({});
    expect(retract(1)).toEqual({ crate: 1 });
});

/** So many minutes into 2026. */
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));

it("keeps what the store told last of each purchase, in whatever order it is listed", () => {
    const reversal = { transactionId: "1", reversedAt: at(20) };
    // Refunded before the reversal and told of after it, and the other way round.
    const again = { transactionId: "1", voidedAt: at(10), signedAt: at(30) };
    const before = { transactionId: "1", voidedAt: at(5), signedAt: at(15) };
    const other = { transactionId: "2", voidedAt: at(1) };

    for (const listed of [
        [before, reversal, other],
        [reversal, other, before],
    ]) {
        expect(latestNotices(listed)).toHaveLength(2);
        expect(latestNotices(listed)).toEqual(expect.arrayContaining([reversal, other]));
        expect(latestNotices([again, ...listed])).toEqual(expect.arrayContaining([again, other]));
    }

    // Told at the same moment, the reversal counts, as it does for the ledger.
    const refund = { transactionId: "1", voidedAt: at(20) };
    expect(latestNotices([refund, reversal])).toEqual([reversal]);
    expect(latestNotices([reversal, refund])).toEqual([reversal]);
});
