import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    DomainError,
    foundBase,
    parseContentPack,
    purchaseOffer,
    storeOf,
    type Base,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    items: load("items.json"),
    store: load("store.json"),
};

const withStore = (store: unknown) => () => parseContentPack({ ...files, store });
const offer = (extra: Record<string, unknown> = {}) => ({
    id: "deal",
    currency: "beta",
    price: 10,
    reward: { resources: { alpha: 5 } },
    ...extra,
});

describe("store offers in the pack", () => {
    it("parses offers, with availability as dates", () => {
        const pack = parseContentPack(files);
        expect(pack.store.map((entry) => entry.id)).toEqual([
            "crate-deal",
            "speedup-pack",
            "weekend-deal",
        ]);
        expect(pack.store[2].availableFrom).toEqual(new Date("2026-01-03T00:00:00Z"));
        expect(parseContentPack({ ...files, store: undefined }).store).toEqual([]);
    });

    it("rejects duplicate ids and an unknown or ambiguous currency", () => {
        expect(withStore([offer(), offer()])).toThrow(/duplicate store offer "deal"/);
        expect(withStore([offer({ currency: "gems" })])).toThrow(/"gems" is no resource or item/);
        const items = [...files.items, { id: "beta", effect: { type: "resources", amounts: {} } }];
        expect(() => parseContentPack({ ...files, items, store: [offer()] })).toThrow(
            /"beta" is both a resource and an item/
        );
    });

    it("rejects unknown reward ids, a bad price and an availability ending before it starts", () => {
        expect(withStore([offer({ reward: { items: { nope: 1 } } })])).toThrow(/nope/);
        expect(withStore([offer({ price: 0 })])).toThrow();
        expect(withStore([offer({ limit: 0 })])).toThrow();
        expect(
            withStore([
                offer({
                    availableFrom: "2026-01-02T00:00:00Z",
                    availableUntil: "2026-01-01T00:00:00Z",
                }),
            ])
        ).toThrow(/an offer must end after it starts/);
    });

    it("rejects unknown prerequisite ids and VIP levels outside the pack's ladder", () => {
        expect(
            withStore([offer({ requires: { levels: [{ buildingId: "missing", level: 1 }] } })])
        ).toThrow(/unknown building "missing"/);
        expect(
            withStore([offer({ requires: { levels: [{ researchId: "missing", level: 1 }] } })])
        ).toThrow(/unknown research "missing"/);
        expect(withStore([offer({ requires: { vipLevel: 1 } })])).toThrow(/configured VIP level/);
        expect(() =>
            parseContentPack({
                ...files,
                vip: { levels: [{ points: 0 }] },
                store: [offer({ requires: { vipLevel: 1 } })],
            })
        ).toThrow(/configured VIP level/);
    });
});

const pack = parseContentPack({
    ...files,
    events: [
        {
            id: "spend-drive",
            durationSeconds: 3600,
            rules: [
                {
                    on: "purchase.made",
                    where: { currency: "beta" },
                    points: { per: "price", each: 10, points: 1 },
                },
            ],
            tiers: [{ points: 10, reward: { resources: { alpha: 1 } } }],
        },
    ],
});

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const DAY = 86_400;

const code = (fn: () => unknown) => {
    try {
        fn();
    } catch (e) {
        if (e instanceof DomainError) {
            return e.code;
        }
        throw e;
    }
    return undefined;
};

const ready = (extra: Partial<Base> = {}): Base => ({
    ...foundBase(pack, { id: "c1", accountId: "a1", homeWorldId: "world" }, t0),
    resources: { alpha: 500, beta: 500 },
    resourcesAt: t0,
    buildings: {},
    ...extra,
});

describe("buying an offer", () => {
    it("requires every configured building, research and VIP level before buying", () => {
        const gated = parseContentPack({
            ...files,
            research: load("research.json"),
            vip: { levels: [{ points: 0 }, { points: 5 }] },
            store: [
                offer({
                    requires: {
                        levels: [
                            { buildingId: "alpha-producer", level: 1 },
                            { researchId: "research-a", level: 1 },
                        ],
                        vipLevel: 1,
                    },
                }),
            ],
        });
        const eligible = ready({
            buildings: { "alpha-producer": [1] },
            research: { "research-a": 1 },
            vipPoints: 5,
        });
        for (const unmet of [{ buildings: {} }, { research: {} }, { vipPoints: 4 }]) {
            const base = { ...eligible, ...unmet };
            expect(storeOf(gated, base, t0)[0]).toMatchObject({ locked: true, available: false });
            expect(code(() => purchaseOffer(gated, base, "deal", t0))).toBe("OFFER_LOCKED");
        }
        expect(storeOf(gated, eligible, t0)[0]).toMatchObject({ locked: false, available: true });
        expect(purchaseOffer(gated, eligible, "deal", t0).purchases).toEqual({ deal: 1 });
    });

    it("deducts the price, credits the reward, counts it and files a report", () => {
        const bought = purchaseOffer(pack, ready(), "crate-deal", at(10));
        expect(bought.resources.beta).toBe(400);
        expect(bought.items).toEqual({ "crate-alpha": 1 });
        expect(bought.purchases).toEqual({ "crate-deal": 1 });
        expect(bought.reports.at(-1)).toMatchObject({
            id: "purchase:crate-deal:1",
            type: "store.purchased",
            at: at(10),
            payload: {
                offerId: "crate-deal",
                currency: "beta",
                price: 100,
                reward: { resources: {}, items: { "crate-alpha": 1 } },
            },
        });
    });

    it("pays in an item when the currency is one", () => {
        const bought = purchaseOffer(
            pack,
            ready({ items: { "crate-alpha": 1 } }),
            "speedup-pack",
            t0
        );
        expect(bought.items).toEqual({ "crate-alpha": 0, "speedup-1m": 3 });
        expect(code(() => purchaseOffer(pack, bought, "speedup-pack", t0))).toBe(
            "INSUFFICIENT_ITEMS"
        );
    });

    it("refuses an unknown offer, a short balance, the limit and an offer off sale", () => {
        expect(code(() => purchaseOffer(pack, ready(), "nope", t0))).toBe("UNKNOWN_OFFER");
        expect(
            code(() => purchaseOffer(pack, ready({ resources: { beta: 99 } }), "crate-deal", t0))
        ).toBe("INSUFFICIENT_RESOURCES");

        const twice = purchaseOffer(
            pack,
            purchaseOffer(pack, ready(), "crate-deal", t0),
            "crate-deal",
            t0
        );
        expect(twice.resources.beta).toBe(300);
        expect(code(() => purchaseOffer(pack, twice, "crate-deal", t0))).toBe(
            "PURCHASE_LIMIT_REACHED"
        );

        expect(code(() => purchaseOffer(pack, ready(), "weekend-deal", at(2 * DAY - 1)))).toBe(
            "OFFER_UNAVAILABLE"
        );
        expect(purchaseOffer(pack, ready(), "weekend-deal", at(2 * DAY)).resources.beta).toBe(600);
        expect(code(() => purchaseOffer(pack, ready(), "weekend-deal", at(4 * DAY)))).toBe(
            "OFFER_UNAVAILABLE"
        );
    });

    it("records a purchase.made fact that events score at the purchase time", () => {
        const window = {
            id: "w1",
            templateId: "spend-drive",
            startsAt: t0,
            endsAt: at(3600),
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
        const base = ready({ events: [progress] });

        const bought = purchaseOffer(pack, base, "crate-deal", at(60));
        expect(bought.events[0].points).toBe(10);
        // Paid in an item, so the rule's `where` doesn't match.
        const withItem = purchaseOffer(
            pack,
            { ...bought, items: { "crate-alpha": 1 } },
            "speedup-pack",
            at(61)
        );
        expect(withItem.events[0].points).toBe(10);
    });
});

describe("the store view", () => {
    it("lists each offer with what the base bought and whether it is on sale", () => {
        const base = { ...ready(), purchases: { "crate-deal": 2 } };
        expect(storeOf(pack, base, t0)).toEqual([
            expect.objectContaining({
                id: "crate-deal",
                purchased: 2,
                remaining: 0,
                available: false,
            }),
            expect.objectContaining({
                id: "speedup-pack",
                purchased: 0,
                remaining: null,
                available: true,
            }),
            expect.objectContaining({
                id: "weekend-deal",
                purchased: 0,
                remaining: null,
                available: false,
            }),
        ]);
    });
});
