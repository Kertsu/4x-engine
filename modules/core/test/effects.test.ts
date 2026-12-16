import { describe, expect, it } from "vitest";

import {
    baseEffectPercent,
    foundBase,
    nodeArrivalOf,
    parseContentPack,
    settle,
    startGather,
    startResearch,
    startUpgrade,
    type Base,
} from "../src/index.js";

const files = {
    resources: [
        { id: "alpha", defaultStorage: 1000 },
        { id: "beta", defaultStorage: 1000 },
    ],
    buildings: [
        { id: "yard", startingLevel: 1, levels: [{ buildSeconds: 0 }] },
        {
            id: "depot",
            levels: [
                { buildSeconds: 10, effects: [{ type: "load", percent: 10 }] },
                { buildSeconds: 10, effects: [{ type: "load", percent: 30 }] },
                { buildSeconds: 10 },
            ],
        },
    ],
    units: [
        {
            id: "carrier",
            trainSeconds: 1,
            trainedIn: "yard",
            stats: { hp: 10, atk: 1, load: 100 },
        },
    ],
    research: [
        {
            id: "lore",
            levels: [
                { researchSeconds: 10, effects: [{ type: "load", percent: 5 }] },
                { researchSeconds: 10, effects: [{ type: "load", percent: 7 }] },
            ],
        },
    ],
    roles: [{ id: "role", effects: [{ type: "load", percent: 100 }] }],
    vip: {
        levels: [{ points: 0 }, { points: 5, effects: [{ type: "load", percent: 1000 }] }],
    },
    // 1 × 1 bases keep travel exact: (6, 4) is 6 tiles, 60 s, from both nodes.
    map: {
        width: 20,
        height: 20,
        secondsPerTile: 10,
        baseSize: 1,
        nodes: [
            {
                id: "alpha-node",
                resource: "alpha",
                amount: 1000,
                ratePerHour: 3600,
                x: 6,
                y: 10,
                respawnSeconds: 60,
            },
        ],
    },
};
const pack = parseContentPack(files);

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
const found = (overrides: Partial<Base> = {}): Base => ({
    ...foundBase(pack, { id: "base", accountId: "account" }, t0),
    position: { x: 6, y: 4 },
    units: { carrier: 1 },
    ...overrides,
});
const load = (base: Base) => baseEffectPercent(pack, base, "load");
const withDepotEffect = (effect: unknown) =>
    parseContentPack({
        ...files,
        buildings: [
            files.buildings[0],
            { id: "depot", levels: [{ buildSeconds: 10, effects: [effect] }] },
        ],
    });

const EFFECT_TYPES = ["load", "gatherSpeed", "transferTax", "transferSpeed", "scoutSpeed"];
/** The pack with one `effect` on a building level, research level, role or VIP level. */
const withEffect = (source: "building" | "research" | "role" | "vip", effect: unknown) =>
    parseContentPack({
        ...files,
        ...(source === "building" && {
            buildings: [
                files.buildings[0],
                { id: "depot", levels: [{ buildSeconds: 1, effects: [effect] }] },
            ],
        }),
        ...(source === "research" && {
            research: [{ id: "lore", levels: [{ researchSeconds: 1, effects: [effect] }] }],
        }),
        ...(source === "role" && { roles: [{ id: "role", effects: [effect] }] }),
        ...(source === "vip" && { vip: { levels: [{ points: 0, effects: [effect] }] } }),
    });

describe("effects of buildings and research", () => {
    it("adds a building's, a research's, the role's and the VIP level's effects", () => {
        expect(load(found())).toBe(0);
        expect(
            load(found({ buildings: { depot: [2] }, research: { lore: 1 }, role: "role" }))
        ).toBe(30 + 5 + 100);
        expect(
            load(
                found({
                    buildings: { depot: [2] },
                    research: { lore: 1 },
                    role: "role",
                    vipPoints: 5,
                })
            )
        ).toBe(30 + 5 + 100 + 1000);
    });

    it("counts only the current level of each building and research", () => {
        expect(load(found({ buildings: { depot: [1] } }))).toBe(10);
        expect(load(found({ buildings: { depot: [2] } }))).toBe(30);
        // Level 3 has no effects, and earlier levels don't stack.
        expect(load(found({ buildings: { depot: [3] } }))).toBe(0);
        expect(load(found({ research: { lore: 2 } }))).toBe(7);
        expect(load(found({ research: { lore: 0 } }))).toBe(0);
    });

    it("counts each built copy of a building at its own level", () => {
        expect(load(found({ buildings: { depot: [2, 1, 0] } }))).toBe(30 + 10);
        expect(load(found({ buildings: { depot: [0, 0] } }))).toBe(0);
    });

    it("counts a level finished by the moment of dispatch, from a base not yet settled", () => {
        const building = startUpgrade(pack, found(), { id: "b1", buildingId: "depot" }, t0);
        const researching = startResearch(pack, building, { id: "r1", researchId: "lore" }, t0);
        expect(load(researching)).toBe(0);

        // Both finish at 10; the base was last settled at 0.
        const sent = startGather(
            pack,
            researching,
            { id: "m1", nodeId: "alpha-node" },
            { carrier: 1 },
            at(10)
        );
        expect(sent.marches[0].gather).toMatchObject({ loadPercent: 10 + 5 });
    });

    it("keeps a gathering march's load fixed when a level finishes while it is out", () => {
        const building = startUpgrade(pack, found(), { id: "b1", buildingId: "depot" }, t0);
        const sent = startGather(
            pack,
            building,
            { id: "m1", nodeId: "alpha-node" },
            { carrier: 1 },
            t0
        );
        expect(sent.marches[0].gather).toMatchObject({ loadPercent: 0 });

        // The depot finishes at 10, while the march walks; it still carries 100.
        const rows = [nodeArrivalOf(sent.id, sent.marches[0])];
        const home = settle(pack, sent, at(1000), { nodeArrivals: rows });
        expect(home.buildings.depot).toEqual([1]);
        expect(home.marches[0].result).toMatchObject({ gathered: { alpha: 100 } });
    });

    it("leaves a pack without effects as it was", () => {
        const plain = parseContentPack({
            resources: files.resources,
            buildings: [{ id: "yard", startingLevel: 1, levels: [{ buildSeconds: 0 }] }],
            research: [{ id: "lore", levels: [{ researchSeconds: 10 }] }],
        });
        expect(plain.buildings[0].levels[0].effects).toEqual([]);
        expect(plain.research[0].levels[0].effects).toEqual([]);
        const base = {
            ...foundBase(plain, { id: "b", accountId: "a" }, t0),
            research: { lore: 1 },
        };
        for (const type of [
            "load",
            "gatherSpeed",
            "transferTax",
            "transferSpeed",
            "scoutSpeed",
        ] as const) {
            expect(baseEffectPercent(plain, base, type)).toBe(0);
        }
    });

    it.each(EFFECT_TYPES)("allows %s effects up to 1,000,000 % in every source", (type) => {
        for (const source of ["building", "research", "role", "vip"] as const) {
            expect(() => withEffect(source, { type, percent: 1_000_000 })).not.toThrow();
            expect(() => withEffect(source, { type, percent: 1_000_001 })).toThrow(
                /percent is at most 1000000\n.*effects\[0\]\.percent/
            );
        }
    });

    it("validates building and research effects like a role's", () => {
        expect(() => withDepotEffect({ type: "nope", percent: 1 })).toThrow(/effects/);
        expect(() => withDepotEffect({ type: "load", percent: -101 })).toThrow(/effects/);
        expect(() => withDepotEffect({ type: "load", percent: 1, extra: 1 })).toThrow(/effects/);
        expect(() =>
            parseContentPack({
                ...files,
                research: [
                    {
                        id: "lore",
                        levels: [{ researchSeconds: 1, effects: [{ type: "nope", percent: 1 }] }],
                    },
                ],
            })
        ).toThrow(/research/);
    });
});
