import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { parseContentPack } from "../src/index.js";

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
});
