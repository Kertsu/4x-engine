import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    chooseRole,
    DomainError,
    foundBase,
    grantsFor,
    parseContentPack,
    retiredHoldings,
    settle,
    slotsUnlocked,
    startResearch,
    startTraining,
    startUpgrade,
    useItem,
    type Base,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));

const workshop = {
    id: "workshop",
    levels: [
        { buildSeconds: 10, productionPerHour: { alpha: 3600 } },
        { buildSeconds: 10, cost: { alpha: 10 }, productionPerHour: { alpha: 7200 } },
    ],
};
const veteran = { id: "veteran", trainSeconds: 30, trainedIn: "storehouse" };
const lore = {
    id: "lore",
    levels: [
        { researchSeconds: 10, grants: { marches: 1 } },
        { researchSeconds: 10, grants: { marches: 1 } },
    ],
};
const gamma = { id: "gamma", defaultStorage: 100 };
const oldCrate = { id: "old-crate", effect: { type: "resources", amounts: { alpha: 200 } } };

/** The fixture pack with one more building, unit, research and resource; `retire` retires them. */
const packFiles = (retire: boolean) => {
    const retired = retire ? { retired: true } : {};
    const mark = (entries: Array<{ id: string }>, ids: Array<string>) =>
        entries.map((entry) => (ids.includes(entry.id) ? { ...entry, ...retired } : entry));

    return {
        resources: [...load("resources.json"), { ...gamma, ...retired }],
        buildings: [...load("buildings.json"), { ...workshop, ...retired }],
        units: [...load("units.json"), { ...veteran, ...retired }],
        encounters: load("encounters.json"),
        items: [...load("items.json"), { ...oldCrate, ...retired }],
        research: [...load("research.json"), { ...lore, ...retired }],
        roles: mark(load("roles.json"), ["role-a"]),
        commanders: [
            { id: "warden", slots: ["leader"], ...retired },
            { id: "beetle", slots: ["companion"] },
        ],
    };
};
const before = parseContentPack(packFiles(false));
const after = parseContentPack(packFiles(true));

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

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);

const rich = (extra: Partial<Base> = {}): Base => ({
    ...foundBase(before, { id: "c1", accountId: "a1", homeWorldId: "world" }, t0),
    resources: { alpha: 900, beta: 900, gamma: 50 },
    buildings: { "alpha-producer": [1], storehouse: [1], processor: [0], workshop: [1] },
    ...extra,
});

describe("a retired building", () => {
    it("can't be built or upgraded", () => {
        expect(
            code(() => startUpgrade(after, rich(), { id: "j", buildingId: "workshop" }, t0))
        ).toBe("RETIRED");
        const unbuilt = rich({ buildings: { "alpha-producer": [1], workshop: [0] } });
        expect(
            code(() => startUpgrade(after, unbuilt, { id: "j", buildingId: "workshop" }, t0))
        ).toBe("RETIRED");
        expect(slotsUnlocked(after, unbuilt).workshop).toEqual([false]);
        expect(slotsUnlocked(before, unbuilt).workshop).toEqual([true]);
    });

    it("finishes a queued upgrade, and its levels keep producing", () => {
        const queued = startUpgrade(before, rich(), { id: "j", buildingId: "workshop" }, t0);

        const built = settle(after, queued, at(10));
        expect(built.buildings.workshop).toEqual([2]);
        expect(built.buildQueue).toEqual([]);
        expect(slotsUnlocked(after, built).workshop).toEqual([true]);

        const later = settle(after, built, at(20));
        // Level 2 makes 2 alpha a second, the starting producer 0.1.
        expect(later.resources.alpha - built.resources.alpha).toBeCloseTo(21, 5);
    });
});

describe("a retired unit", () => {
    it("can't be trained, and a job already training finishes", () => {
        const training = startTraining(
            before,
            rich(),
            { id: "j", unitId: "veteran", count: 2 },
            t0
        );
        expect(
            code(() => startTraining(after, rich(), { id: "j", unitId: "veteran", count: 1 }, t0))
        ).toBe("RETIRED");

        expect(settle(after, training, at(60)).units.veteran).toBe(2);
    });
});

describe("a retired research", () => {
    it("can't start, a running level finishes, and its levels keep their grants", () => {
        const running = startResearch(before, rich(), { id: "j", researchId: "lore" }, t0);
        expect(code(() => startResearch(after, rich(), { id: "j", researchId: "lore" }, t0))).toBe(
            "RETIRED"
        );

        const done = settle(after, running, at(10));
        expect(done.research.lore).toBe(1);
        expect(grantsFor(after, done).marches).toBe(grantsFor(after, rich()).marches + 1);
        expect(
            code(() => startResearch(after, done, { id: "k", researchId: "lore" }, at(10)))
        ).toBe("RETIRED");
    });
});

describe("a retired role", () => {
    it("can't be picked, and a base that holds it keeps its grants", () => {
        expect(code(() => chooseRole(after, rich(), "role-a", t0))).toBe("RETIRED");
        expect(chooseRole(after, rich(), "role-b", t0).role).toBe("role-b");

        const holder = chooseRole(before, rich(), "role-a", t0);
        expect(grantsFor(after, settle(after, holder, at(1))).marches).toBe(
            grantsFor(after, rich()).marches + 1
        );
    });
});

describe("retired resources and items", () => {
    it("keep their balances and stacks, and the stacks can be used", () => {
        const holder = rich({ items: { "old-crate": 2 } });

        const settled = settle(after, holder, at(1));
        expect(settled.resources.gamma).toBe(50);
        const { base: used } = useItem(after, settled, "old-crate", at(1));
        expect(used.items["old-crate"]).toBe(1);
        expect(used.resources.alpha).toBe(settled.resources.alpha + 200);
    });
});

describe("what a base holds of retired entries", () => {
    it("is listed by kind, leaving out what it doesn't hold", () => {
        expect(retiredHoldings(after, rich({ buildings: { workshop: [0] } }))).toEqual({
            resources: ["gamma"],
        });

        const training = startTraining(
            before,
            rich(),
            { id: "j", unitId: "veteran", count: 1 },
            t0
        );
        const commanders = ["beetle", "warden"].map((commanderId) => ({
            commanderId,
            unlockedAt: t0,
            xp: 0,
            stars: 1,
        }));
        const holder = chooseRole(
            before,
            { ...training, items: { "old-crate": 1 }, commanders },
            "role-a",
            t0
        );
        expect(
            retiredHoldings(
                after,
                startResearch(before, holder, { id: "r", researchId: "lore" }, t0)
            )
        ).toEqual({
            resources: ["gamma"],
            buildings: ["workshop"],
            units: ["veteran"],
            research: ["lore"],
            items: ["old-crate"],
            roles: ["role-a"],
            commanders: ["warden"],
        });
        expect(retiredHoldings(before, holder)).toEqual({});
    });
});
