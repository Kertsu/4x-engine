import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    claimQuestStep,
    emptyProgress,
    eventStatus,
    foundBase,
    parseContentPack,
    productsOf,
    questStatuses,
    recordFact,
    requireLevels,
    settle,
    startResearch,
    startTraining,
    startUpgrade,
    storeOf,
    unmetRequirements,
    type Base,
} from "../src/index.js";

const directory = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string) => JSON.parse(readFileSync(new URL(file, directory), "utf8"));
const reward = { resources: { alpha: 1 } };
const hall = { buildingId: "hall", level: 2 };
const study = { researchId: "study", level: 1 };
const either = { anyOf: [hall, study] };

/** A pack in which each place that lists requirements has `requires`. */
const filesWith = (requires: Array<unknown>) => ({
    resources: load("resources.json"),
    buildings: [
        { id: "hall", levels: [{ buildSeconds: 1 }, { buildSeconds: 1 }, { buildSeconds: 1 }] },
        { id: "gated", levels: [{ buildSeconds: 1, requires }] },
    ],
    units: [{ id: "gated", trainSeconds: 1, trainedIn: "hall", requires }],
    research: [
        { id: "study", levels: [{ researchSeconds: 10 }] },
        { id: "gated", levels: [{ researchSeconds: 1, requires }] },
    ],
    events: [
        {
            id: "gated",
            durationSeconds: 60,
            rules: [{ on: "attack.won", points: 1 }],
            requires,
        },
    ],
    quests: {
        quests: [
            { id: "gated", reset: "none", requires, steps: [{ reach: requires, reward }] },
            { id: "reach", reset: "none", steps: [{ reach: requires, reward }] },
        ],
    },
    store: [{ id: "gated", currency: "beta", price: 1, reward, requires: { levels: requires } }],
    products: [{ id: "gated", reward, requires: { levels: requires } }],
});
const parse = (requires: Array<unknown>) => parseContentPack(filesWith(requires));

/** Where `filesWith` puts its list, as boot errors spell the path. */
const places = [
    "buildings[1].levels[0].requires",
    "units[0].requires",
    "research[1].levels[0].requires",
    "events[0].requires",
    "quests.quests[0].requires",
    "quests.quests[1].steps[0].reach",
    "store[0].requires.levels",
    "products[0].requires.levels",
];

const now = new Date("2026-01-01T00:00:00Z");
const pack = parse([either]);
const window = {
    id: "window",
    templateId: "gated",
    startsAt: now,
    endsAt: new Date(now.getTime() + 60_000),
    createdAt: now,
    worldIds: null,
};
const baseWith = (levels: Partial<Pick<Base, "buildings" | "research">>): Base => ({
    ...foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now),
    buildings: { hall: [1] },
    events: [emptyProgress(window)],
    ...levels,
});
const notMet = expect.objectContaining({ code: "PREREQUISITE_NOT_MET" });

/** Each option alone, and a base that has neither. */
const bases = [
    ["the first option", baseWith({ buildings: { hall: [2] } }), true],
    ["the second option", baseWith({ research: { study: 1 } }), true],
    ["no option", baseWith({}), false],
] as const;

describe("anyOf", () => {
    it.each(bases)("gates builds, training and research with %s", (_name, base, met) => {
        for (const start of [
            () => startUpgrade(pack, base, { id: "job", buildingId: "gated" }, now),
            () => startTraining(pack, base, { id: "job", unitId: "gated", count: 1 }, now),
            () => startResearch(pack, base, { id: "job", researchId: "gated" }, now),
        ]) {
            if (met) {
                expect(start).not.toThrow();
            } else {
                expect(start).toThrow(notMet);
                expect(start).toThrow("requires building hall level 2 or research study level 1");
            }
        }
    });

    it.each(bases)("gates events, quests and offers with %s", (_name, base, met) => {
        const unmet = met ? [] : [either];
        expect(eventStatus(pack, base, window, now)).toMatchObject({ eligible: met, unmet });
        const fact = {
            kind: "attack.won",
            occurredAt: now,
            allianceId: null,
            worldId: "world",
            attributes: {},
        };
        expect(recordFact(pack, base, fact).events[0].points).toBe(met ? 1 : 0);

        const [gated, reach] = questStatuses(pack, base, now);
        expect(gated).toMatchObject({ locked: !met, unmet });
        expect(reach).toMatchObject({ locked: false, unmet: [], steps: [{ reached: met, unmet }] });
        const claim = () => claimQuestStep(pack, base, "reach", 0, now);
        if (met) {
            expect(claim).not.toThrow();
        } else {
            expect(claim).toThrow(expect.objectContaining({ code: "STEP_NOT_REACHED" }));
        }

        expect(storeOf(pack, base, now)[0].locked).toBe(!met);
        expect(productsOf(pack, base, new Map(), [], new Map(), now)[0].locked).toBe(!met);
    });

    it("is ANDed with the other entries, each unmet one listed whole", () => {
        const first = { buildingId: "hall", level: 1 };
        const other = { anyOf: [{ buildingId: "gated", level: 1 }, study] };
        const requirements = [first, either, other];
        const unmet = (base: Pick<Base, "buildings" | "research">) =>
            unmetRequirements(base, requirements);

        expect(unmet({ buildings: {}, research: {} })).toEqual(requirements);
        expect(unmet({ buildings: {}, research: { study: 1 } })).toEqual([first]);
        expect(unmet({ buildings: { hall: [2] }, research: {} })).toEqual([other]);
        expect(unmet({ buildings: { hall: [1] }, research: { study: 1 } })).toEqual([]);
        expect(() =>
            requireLevels({ buildings: { hall: [2] }, research: {} }, requirements)
        ).toThrow("requires building gated level 1 or research study level 1");
    });
});

describe("research requirements of buildings and units", () => {
    const gated = parse([study]);

    it("count completed research only", () => {
        const researching = startResearch(
            gated,
            baseWith({}),
            { id: "job", researchId: "study" },
            now
        );
        for (const start of [
            (base: Base, at: Date) =>
                startUpgrade(gated, base, { id: "job", buildingId: "gated" }, at).buildQueue,
            (base: Base, at: Date) =>
                startTraining(gated, base, { id: "job", unitId: "gated", count: 1 }, at)
                    .trainingQueue,
        ]) {
            expect(() => start(researching, new Date(now.getTime() + 9_999))).toThrow(notMet);
            const done = new Date(now.getTime() + 10_000);
            expect(settle(gated, researching, done).research).toEqual({ study: 1 });
            expect(start(researching, done)).toHaveLength(1);
        }
    });
});

/** The message `parseContentPack` fails with, or undefined for a valid pack. */
const bootError = (files: Parameters<typeof parseContentPack>[0]) => {
    try {
        parseContentPack(files);
    } catch (error) {
        return error instanceof Error ? error.message : undefined;
    }
    return undefined;
};

/** A pack whose second building level and second research level have these `requires`. */
const ownFilesWith = (buildingRequires: Array<unknown>, researchRequires: Array<unknown> = []) => ({
    resources: load("resources.json"),
    buildings: [
        {
            id: "own",
            levels: [{ buildSeconds: 1 }, { buildSeconds: 1, requires: buildingRequires }],
        },
    ],
    research: [
        {
            id: "own",
            levels: [{ researchSeconds: 1 }, { researchSeconds: 1, requires: researchRequires }],
        },
    ],
});
/** How boot reports a level whose entry at `path` no base ever meets. */
const neverBuilt = (entry: string, path: string) =>
    `level can never be built: no base reaches ${entry}\n  → at ${path}`;
const building = (level: number) => ({ buildingId: "own", level });
const research = (level: number) => ({ researchId: "own", level });

describe("requirements at boot", () => {
    it.each([
        [
            "an unknown building",
            { anyOf: [hall, { buildingId: "x", level: 1 }] },
            'unknown building "x"',
            ".anyOf[1]",
        ],
        [
            "an unknown research",
            { anyOf: [{ researchId: "x", level: 1 }, hall] },
            'unknown research "x"',
            ".anyOf[0]",
        ],
        ["an unknown plain research", { researchId: "x", level: 1 }, 'unknown research "x"', ""],
        ["one option", { anyOf: [hall] }, "Too small: expected array to have >=2 items", ".anyOf"],
        [
            "a nested anyOf",
            { anyOf: [hall, either] },
            "expected { buildingId, level } or { researchId, level }",
            ".anyOf[1]",
        ],
        [
            "a level below 1",
            { anyOf: [hall, { researchId: "study", level: 0 }] },
            "Too small: expected number to be >0",
            ".anyOf[1].level",
        ],
        ["a level beside anyOf", { ...either, level: 1 }, 'Unrecognized key: "level"', ""],
        ["an unknown key", { ...hall, levels: 1 }, 'Unrecognized key: "levels"', ""],
    ])("rejects %s everywhere, naming the entry", (_name, entry, message, path) => {
        const error = bootError(filesWith([hall, entry]));
        for (const place of places) {
            expect(error).toContain(`✖ ${message}\n  → at ${place}[1]${path}`);
        }
    });

    it("rejects a level that only its own building or research could unlock", () => {
        expect(bootError(ownFilesWith([building(2)]))).toContain(
            neverBuilt("building own level 2", "buildings[0].levels[1].requires[0]")
        );
        expect(bootError(ownFilesWith([{ anyOf: [building(2), building(3)] }]))).toContain(
            neverBuilt(
                "building own level 2 or building own level 3",
                "buildings[0].levels[1].requires[0]"
            )
        );
        expect(bootError(ownFilesWith([], [research(2)]))).toContain(
            neverBuilt("research own level 2", "research[0].levels[1].requires[0]")
        );
        for (const entry of [building(2), { anyOf: [building(2), building(3)] }]) {
            expect(bootError(ownFilesWith([entry]))).not.toContain("research[0]");
            expect(bootError(ownFilesWith([], [research(2)]))).not.toContain("buildings[0]");
        }
        for (const entry of [
            building(1),
            research(1),
            research(2),
            { anyOf: [building(2), building(1)] },
            { anyOf: [building(2), research(2)] },
        ]) {
            expect(bootError(ownFilesWith([entry]))).toBeUndefined();
        }
    });

    it("rejects levels that wait for each other, or for a level that doesn't exist", () => {
        const eitherOwn = { anyOf: [building(2), research(2)] };
        const circle = bootError(ownFilesWith([eitherOwn], [eitherOwn]));
        expect(circle).toContain("→ at buildings[0].levels[1].requires[0]");
        expect(circle).toContain("→ at research[0].levels[1].requires[0]");

        expect(bootError(ownFilesWith([research(3)]))).toContain(
            neverBuilt("research own level 3", "buildings[0].levels[1].requires[0]")
        );
    });

    it("keeps plain entries as the pack wrote them", () => {
        const { buildings, units } = parseContentPack({
            resources: load("resources.json"),
            buildings: load("buildings.json"),
            units: load("units.json"),
        });
        expect(buildings[0].levels.map((level) => level.requires)).toEqual([
            [],
            [],
            [{ buildingId: "storehouse", level: 1 }],
        ]);
        expect(units[1].requires).toEqual([{ buildingId: "processor", level: 1 }]);
    });
});
