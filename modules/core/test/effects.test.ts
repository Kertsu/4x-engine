import { describe, expect, it } from "vitest";

import {
    baseEffectPercent,
    foundBase,
    nodeArrivalOf,
    parseContentPack,
    replayNode,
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
    // 1 × 1 bases keep travel exact: (6, 4) is 6 tiles, 60 s, from both nodes. Each gathers 1
    // per second without effects.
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
            {
                id: "beta-node",
                resource: "beta",
                amount: 1000,
                ratePerHour: 3600,
                x: 0,
                y: 4,
                respawnSeconds: 60,
            },
        ],
    },
};
const pack = parseContentPack(files);

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
const found = (overrides: Partial<Base> = {}): Base => ({
    ...foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, t0),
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

const EFFECT_TYPES = [
    "load",
    "gatherSpeed",
    "transferTax",
    "transferSpeed",
    "scoutSpeed",
    "hospitalCapacity",
    "transferLoad",
];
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
            ...foundBase(plain, { id: "b", accountId: "a", homeWorldId: "world" }, t0),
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

describe("gatherSpeed for one resource", () => {
    const gatherPack = parseContentPack({
        ...files,
        buildings: [
            ...files.buildings,
            {
                id: "mill",
                startingLevel: 1,
                levels: [
                    {
                        buildSeconds: 0,
                        effects: [{ type: "gatherSpeed", percent: 100, resource: "alpha" }],
                    },
                ],
            },
        ],
        roles: [{ id: "role", effects: [{ type: "gatherSpeed", percent: 50 }] }],
        vip: {
            levels: [
                { points: 0 },
                { points: 5, effects: [{ type: "gatherSpeed", percent: 30, resource: "beta" }] },
            ],
        },
    });
    const gatherer = (overrides: Partial<Base> = {}): Base => ({
        ...foundBase(gatherPack, { id: "base", accountId: "account", homeWorldId: "world" }, t0),
        position: { x: 6, y: 4 },
        units: { carrier: 1 },
        role: "role",
        ...overrides,
    });
    const send = (base: Base, nodeId: string) =>
        startGather(gatherPack, base, { id: `m-${nodeId}`, nodeId }, { carrier: 1 }, t0);

    it("adds to the general percent only at nodes of its resource", () => {
        expect(baseEffectPercent(gatherPack, gatherer(), "gatherSpeed")).toBe(50);
        expect(baseEffectPercent(gatherPack, gatherer(), "gatherSpeed", "alpha")).toBe(150);
        expect(baseEffectPercent(gatherPack, gatherer(), "gatherSpeed", "beta")).toBe(50);

        const atAlpha = send(gatherer(), "alpha-node");
        expect(atAlpha.marches[0].gather).toMatchObject({ speedPercent: 150 });
        const atBeta = send(gatherer(), "beta-node");
        expect(atBeta.marches[0].gather).toMatchObject({ speedPercent: 50 });

        // 2.5 per second at alpha fills 100 in 40 s; 1.5 per second at beta takes 66.667 s.
        const alphaRows = [nodeArrivalOf(atAlpha.id, atAlpha.marches[0])];
        expect(
            replayNode(
                gatherPack,
                { worldId: "world", nodeId: "alpha-node" },
                alphaRows,
                at(1000)
            ).visits.get("m-alpha-node")
        ).toMatchObject({ departsAt: at(60 + 40) });
        const betaRows = [nodeArrivalOf(atBeta.id, atBeta.marches[0])];
        expect(
            replayNode(
                gatherPack,
                { worldId: "world", nodeId: "beta-node" },
                betaRows,
                at(1000)
            ).visits.get("m-beta-node")
        ).toMatchObject({ departsAt: at(60 + 66.667) });
    });

    it("limits a VIP or role effect to its resource the same way", () => {
        const vip = gatherer({ vipPoints: 5 });
        expect(send(vip, "beta-node").marches[0].gather).toMatchObject({ speedPercent: 80 });
        expect(send(vip, "alpha-node").marches[0].gather).toMatchObject({ speedPercent: 150 });

        const rolePack = parseContentPack({
            ...files,
            roles: [
                {
                    id: "role",
                    effects: [{ type: "gatherSpeed", percent: 40, resource: "beta" }],
                },
            ],
        });
        const base = { ...gatherer(), buildings: { yard: [1] } };
        expect(baseEffectPercent(rolePack, base, "gatherSpeed", "beta")).toBe(40);
        expect(baseEffectPercent(rolePack, base, "gatherSpeed", "alpha")).toBe(0);
    });

    it("stops the boot for an unknown resource in any source", () => {
        const effect = { type: "gatherSpeed", percent: 10, resource: "gamma" };
        expect(() => withDepotEffect(effect)).toThrow(
            /unknown resource "gamma"\n.*buildings\[1\]\.levels\[0\]\.effects\[0\]\.resource/
        );
        expect(() =>
            parseContentPack({
                ...files,
                research: [{ id: "lore", levels: [{ researchSeconds: 1, effects: [effect] }] }],
            })
        ).toThrow(/research\[0\]\.levels\[0\]\.effects\[0\]\.resource/);
        expect(() =>
            parseContentPack({ ...files, roles: [{ id: "role", effects: [effect] }] })
        ).toThrow(/roles\[0\]\.effects\[0\]\.resource/);
        expect(() =>
            parseContentPack({ ...files, vip: { levels: [{ points: 0, effects: [effect] }] } })
        ).toThrow(/vip\.levels\[0\]\.effects\[0\]\.resource/);
        // Only gatherSpeed takes a resource.
        expect(() => withDepotEffect({ type: "load", percent: 10, resource: "alpha" })).toThrow(
            /effects/
        );
        expect(() => withDepotEffect({ ...effect, resource: "alpha" })).not.toThrow();
    });
});
