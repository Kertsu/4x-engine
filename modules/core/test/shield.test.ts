import { describe, expect, it } from "vitest";

import {
    addSeconds,
    foundBase,
    isShielded,
    parseContentPack,
    settle,
    shieldSourcesOf,
    startAttack,
    startScout,
    type Base,
} from "../src/index.js";

const shield = { grants: { shield: 1 } };
const other = { grants: { marches: 1 } };
const step = { buildSeconds: 60 };
const study = { researchSeconds: 60 };
const untilBuilding = { buildingId: "hall", level: 3 };

/** Nothing in it gives a shield. */
const plain = {
    resources: [{ id: "wood", starting: 100, defaultStorage: 1000 }],
    buildings: [
        { id: "hall", startingLevel: 1, levels: [step, step, step], slots: [{}, {}] },
        { id: "wall", levels: [step, { ...step, ...other }, step] },
    ],
    units: [{ id: "guard", trainSeconds: 1, trainedIn: "hall", stats: { hp: 1, atk: 1, load: 1 } }],
    research: [{ id: "warding", levels: [{ ...study, ...other }, study] }],
    items: [
        { id: "horn", effect: { type: "perk", seconds: 60, ...other } },
        { id: "chest", effect: { type: "resources", amounts: { wood: 1 } } },
    ],
    roles: [{ id: "scholar", ...other }],
    vip: { levels: [{ points: 0 }, { points: 10, ...other }] },
    base: { grants: { marches: 1, scouts: 1 }, scoutSpeed: 3600 },
};

/** One file changed per source; the wall and the warding give their shield at level 2 only. */
const sources = {
    base: { base: { ...plain.base, grants: { ...plain.base.grants, shield: 1 } } },
    perk: {
        items: [...plain.items, { id: "ward", effect: { type: "perk", seconds: 60, ...shield } }],
    },
    building: {
        buildings: [
            plain.buildings[0],
            { id: "wall", levels: [step, { ...step, ...shield }, step] },
        ],
    },
    research: { research: [{ id: "warding", levels: [study, { ...study, ...shield }] }] },
    role: { roles: [...plain.roles, { id: "warden", ...shield }] },
    vip: { vip: { levels: [{ points: 0 }, { points: 10, ...shield }] } },
    timed: { base: { ...plain.base, beginnerProtection: { seconds: 60 } } },
    beginner: { base: { ...plain.base, beginnerProtection: { seconds: 60, untilBuilding } } },
};
type Source = keyof typeof sources;

const packWith = (...names: Array<Source>) =>
    parseContentPack(Object.assign({}, plain, ...names.map((name) => sources[name])));

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => addSeconds(t0, seconds);
const base: Base = {
    ...foundBase(packWith(), { id: "base", accountId: "a", homeWorldId: "world" }, t0),
    position: { x: 0, y: 0 },
};
const job = { id: "job", startedAt: t0 };
const build = (buildingId: string, targetLevel: number, seconds: number, slot = 0) => ({
    ...job,
    buildingId,
    slot,
    targetLevel,
    endsAt: at(seconds),
});
const research = (targetLevel: number, seconds: number) => ({
    ...job,
    researchId: "warding",
    targetLevel,
    endsAt: at(seconds),
});

describe("a base that nobody saved since", () => {
    const wards = { perks: [{ itemId: "ward", startedAt: t0, endsAt: at(60) }] };

    it.each<[string, Source, Partial<Base>, before: boolean, after: boolean]>([
        ["loses a perk that ran out", "perk", wards, true, false],
        [
            "gains the shield of a finished build",
            "building",
            { buildQueue: [build("wall", 2, 60)] },
            false,
            true,
        ],
        [
            "loses it with the next level",
            "building",
            { buildings: { hall: [1, 0], wall: [2] }, buildQueue: [build("wall", 3, 60)] },
            true,
            false,
        ],
        [
            "gains the shield of a finished research",
            "research",
            { researchQueue: [research(2, 60)] },
            false,
            true,
        ],
        ["loses beginner protection by its time", "timed", {}, true, false],
        [
            "loses beginner protection by a build in any slot",
            "beginner",
            { buildQueue: [build("hall", 3, 30, 1)] },
            true,
            false,
        ],
    ])("%s", (_, source, changes, before, after) => {
        const pack = packWith(source);
        const unsaved = { ...base, ...changes };
        const [change] = [...(changes.buildQueue ?? []), ...(changes.researchQueue ?? [])].map(
            ({ endsAt }) => endsAt
        );
        const end = change ?? at(60);
        const justBefore = new Date(end.getTime() - 1);

        expect([justBefore, end].map((moment) => isShielded(pack, unsaved, moment))).toEqual([
            before,
            after,
        ]);
    });

    it("applies its builds in the order they finish, not in the queue's", () => {
        const pack = packWith("building");
        const buildQueue = [build("wall", 3, 50), build("wall", 2, 40)];
        const shielded = [39, 40, 49, 50].map((seconds) =>
            isShielded(pack, { ...base, buildQueue }, at(seconds))
        );
        expect(shielded).toEqual([false, true, true, false]);
    });
});

describe("what a pack's shields depend on", () => {
    const nothing = {
        role: false,
        perks: false,
        beginnerProtection: false,
        buildingIds: [],
        researchIds: [],
    };

    it.each<[Array<Source>, object]>([
        [[], {}],
        [["perk"], { perks: true }],
        [["building"], { buildingIds: ["wall"] }],
        [["research"], { researchIds: ["warding"] }],
        [["role"], { role: true }],
        [["vip"], {}],
        [["timed"], { beginnerProtection: true }],
        [["beginner"], { beginnerProtection: true, buildingIds: ["hall"] }],
        [
            ["perk", "building", "research", "role", "vip", "beginner"],
            {
                perks: true,
                role: true,
                beginnerProtection: true,
                buildingIds: ["wall", "hall"],
                researchIds: ["warding"],
            },
        ],
        // It always has one, so nothing else matters.
        [["perk", "building", "research", "role", "vip", "base"], {}],
    ])("is only what gives or ends one (%j)", (names, parts) => {
        expect(shieldSourcesOf(packWith(...names)).parts).toEqual({ ...nothing, ...parts });
    });
});

/** A small, seeded pseudo-random generator, so a failing run can be repeated by its seed. */
function randomFrom(seed: number) {
    let state = seed;
    return (limit: number) => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
        return Math.floor((state / 0x80000000) * limit);
    };
}

it("answers for a base as it was saved what an attack and a scout find once it is settled", () => {
    const below = randomFrom(7);
    const pick = <Value>(...values: Array<Value>) => values[below(values.length)];
    // Each source alone, and all together.
    const names: Array<Source> = ["perk", "building", "research", "role", "vip", "beginner"];
    const packs = [...names.map((name) => packWith(name)), packWith(...names), packWith("timed")];
    const seen = { shielded: 0, open: 0, changedUnsaved: 0 };

    for (let round = 0; round < 3000; round++) {
        const pack = packs[below(packs.length)];
        const unsaved: Base = {
            ...base,
            foundedAt: pick(null, at(-55 - below(10)), at(-below(120))),
            beginnerProtectionForfeitedAt: pick(null, null, at(below(10))),
            role: pick(null, null, "scholar", "warden"),
            vipPoints: pick(0, 0, 9, 10),
            buildings: { hall: [1 + below(3), below(3)], wall: [below(4)] },
            research: { warding: below(2) },
            perks: pick([], ["ward"], ["horn", "ward"]).map((itemId) => ({
                itemId,
                startedAt: at(-60),
                endsAt: at(below(12)),
            })),
            buildQueue: [
                ...pick([], [build("wall", 1 + below(3), below(12))]),
                ...pick([], [build("hall", 2 + below(2), below(12), below(2))]),
            ],
            researchQueue: pick([], [research(1 + below(2), below(12))]),
        };
        const now = at(below(12));
        const target = settle(pack, unsaved, now);
        const { pack: narrowed } = shieldSourcesOf(pack);
        const answer = isShielded(narrowed, unsaved, now);

        const sender = { ...base, id: "sender", units: { guard: 1 }, position: { x: 9, y: 9 } };
        const sends = [
            () => startAttack(pack, sender, { id: "march", target }, { guard: 1 }, now),
            () => startScout(pack, sender, { id: "s", target, allied: false, scouts: [] }, now),
        ];
        expect({ round, answer: isShielded(pack, unsaved, now) }).toEqual({ round, answer });
        for (const send of sends) {
            if (answer) {
                expect(send).toThrow(expect.objectContaining({ code: "TARGET_SHIELDED" }));
            } else {
                expect(send).not.toThrow();
            }
        }
        seen[answer ? "shielded" : "open"]++;
        seen.changedUnsaved += answer === isShielded(pack, unsaved, at(-1)) ? 0 : 1;
    }

    // The rounds did reach every kind of case, unsaved changes too.
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(200);
});
