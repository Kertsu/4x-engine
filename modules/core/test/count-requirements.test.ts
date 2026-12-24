import { describe, expect, it } from "vitest";

import {
    addSeconds,
    claimQuestStep,
    emptyProgress,
    eventStatus,
    foundBase,
    parseContentPack,
    productsOf,
    questStatuses,
    recordFact,
    requireChatRequirements,
    requireLevels,
    settle,
    startResearch,
    startTraining,
    startUpgrade,
    storeOf,
    unmetRequirements,
    type Base,
} from "../src/index.js";

const now = new Date("2026-01-01T00:00:00Z");
const reward = { resources: { ore: 1 } };
const level = (buildSeconds = 1, extra: object = {}) => ({ buildSeconds, ...extra });
const levels = (count: number) => Array.from({ length: count }, () => level());

/** Three leafcutters at level 4 or higher, of the four a base may build. */
const three = { buildingId: "leafcutter", level: 4, count: 3 };
const hall = { buildingId: "hall", level: 2 };
const study = { researchId: "study", level: 1 };

/** A pack in which each place that lists requirements has `requires`. */
const filesWith = (requires: Array<unknown>) => ({
    resources: [{ id: "ore", defaultStorage: 100 }],
    buildings: [
        { id: "hall", startingLevel: 1, levels: levels(3) },
        { id: "leafcutter", startingLevel: 1, levels: levels(5), slots: [{}, {}, {}, {}] },
        { id: "gated", levels: [level(1, { requires })] },
        { id: "camp", startingLevel: 1, levels: levels(1), slots: [{}, { requires }] },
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
    store: [{ id: "gated", currency: "ore", price: 1, reward, requires: { levels: requires } }],
    products: [{ id: "gated", reward, requires: { levels: requires } }],
    chat: { world: { requires: { levels: requires } } },
});
const parse = (requires: Array<unknown>) => parseContentPack(filesWith(requires));

/** Where `filesWith` puts its list, as boot errors spell the path. */
const places = [
    "buildings[2].levels[0].requires",
    "buildings[3].slots[1].requires",
    "units[0].requires",
    "research[1].levels[0].requires",
    "events[0].requires",
    "quests.quests[0].requires",
    "quests.quests[1].steps[0].reach",
    "store[0].requires.levels",
    "products[0].requires.levels",
    "chat.world.requires.levels",
];

const pack = parse([three]);
const window = {
    id: "window",
    templateId: "gated",
    startsAt: now,
    endsAt: new Date(now.getTime() + 60_000),
    createdAt: now,
    worldIds: null,
};
const baseWith = (leafcutters: Array<number>, research: Base["research"] = {}): Base => ({
    ...foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now),
    buildings: { hall: [1], leafcutter: leafcutters, gated: [0], camp: [1, 0] },
    research,
    events: [emptyProgress(window)],
});
const notMet = expect.objectContaining({ code: "PREREQUISITE_NOT_MET" });

/** Leafcutter levels, and whether three of them are at level 4 or higher. */
const bases = [
    ["two at the level", [4, 4, 0, 0], false],
    ["three at the level", [4, 4, 4, 0], true],
    ["three at mixed levels at or above it", [5, 1, 4, 4], true],
    ["three, one of them below it", [5, 3, 4, 1], false],
    ["four above it", [5, 5, 5, 5], true],
    ["one saved before the pack had four slots", [5, 5], false],
] as const;

describe("3 leafcutters at level 4", () => {
    it.each(bases)(
        "gate builds, slots, training and research with %s",
        (_name, leafcutters, met) => {
            const base = baseWith([...leafcutters]);
            for (const start of [
                () => startUpgrade(pack, base, { id: "job", buildingId: "gated" }, now),
                () => startUpgrade(pack, base, { id: "job", buildingId: "camp", slot: 1 }, now),
                () => startTraining(pack, base, { id: "job", unitId: "gated", count: 1 }, now),
                () => startResearch(pack, base, { id: "job", researchId: "gated" }, now),
            ]) {
                if (met) {
                    expect(start).not.toThrow();
                } else {
                    expect(start).toThrow(notMet);
                    expect(start).toThrow("requires 3 × building leafcutter level 4");
                }
            }
        }
    );

    it.each(bases)(
        "gate events, quests, offers, products and chat with %s",
        (_name, leafcutters, met) => {
            const base = baseWith([...leafcutters]);
            const unmet = met ? [] : [three];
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
            expect(reach).toMatchObject({ unmet: [], steps: [{ reached: met, unmet }] });
            const claim = () => claimQuestStep(pack, base, "reach", 0, now);
            if (met) {
                expect(claim).not.toThrow();
            } else {
                expect(claim).toThrow(expect.objectContaining({ code: "STEP_NOT_REACHED" }));
            }

            expect(storeOf(pack, base, now)[0].locked).toBe(!met);
            expect(productsOf(pack, base, new Map(), [], new Map(), now)[0].locked).toBe(!met);
            const post = () => requireChatRequirements(pack, pack.chat!.world!, base);
            if (met) {
                expect(post).not.toThrow();
            } else {
                expect(post).toThrow(
                    expect.objectContaining({ code: "CHAT_REQUIREMENTS_NOT_MET" })
                );
            }
        }
    );

    it("counts a finished upgrade, and not one still being built", () => {
        const base = baseWith([4, 4, 3, 0]);
        const upgrading = startUpgrade(
            pack,
            base,
            { id: "job", buildingId: "leafcutter", slot: 2 },
            now
        );
        const unmetAt = (seconds: number) =>
            unmetRequirements(settle(pack, upgrading, addSeconds(now, seconds)), [three]);

        expect(unmetAt(0)).toEqual([three]);
        expect(unmetAt(1)).toEqual([]);
    });

    it("is ANDed with the other entries, and is one option of an anyOf", () => {
        const either = { anyOf: [three, study] };
        const requirements = [hall, three, either];
        const unmet = (leafcutters: Array<number>, research: Base["research"] = {}) =>
            unmetRequirements(
                { buildings: { hall: [2], leafcutter: leafcutters }, research },
                requirements
            );

        expect(unmet([4, 4])).toEqual([three, either]);
        expect(unmet([4, 4], { study: 1 })).toEqual([three]);
        expect(unmet([4, 4, 4])).toEqual([]);
        expect(
            unmetRequirements({ buildings: { leafcutter: [4, 4, 4] }, research: {} }, requirements)
        ).toEqual([hall]);
        expect(() =>
            requireLevels({ buildings: { leafcutter: [4] }, research: {} }, [either])
        ).toThrow("requires 3 × building leafcutter level 4 or research study level 1");
    });

    it("returns count to clients as the pack wrote it, and nothing new without it", () => {
        const base = baseWith([4, 0, 0, 0]);
        const unmetOf = (requires: Array<unknown>) => {
            const written = parse(requires);
            return JSON.stringify([
                eventStatus(written, base, window, now).unmet,
                questStatuses(written, base, now)[0].unmet,
            ]);
        };

        expect(unmetOf([three])).toBe(JSON.stringify([[three], [three]]));
        const plain = { buildingId: "hall", level: 2 };
        expect(unmetOf([plain])).toBe(
            '[[{"buildingId":"hall","level":2}],[{"buildingId":"hall","level":2}]]'
        );
        expect(unmetOf([{ ...plain, count: 1 }])).toBe(
            '[[{"buildingId":"hall","level":2,"count":1}],[{"buildingId":"hall","level":2,"count":1}]]'
        );
        for (const requires of [[plain], [{ ...plain, count: 1 }]]) {
            expect(() =>
                startUpgrade(parse(requires), base, { id: "job", buildingId: "gated" }, now)
            ).toThrow(/^requires building hall level 2$/);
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

describe("count at boot", () => {
    it.each([
        ["on a research", { ...study, count: 1 }, 'Unrecognized key: "count"', ""],
        ["below 1", { ...three, count: 0 }, "Too small: expected number to be >0", ".count"],
        ["above the slots", { ...three, count: 5 }, 'building "leafcutter" has 4 slots', ".count"],
        [
            "above 1 without slots",
            { anyOf: [study, { ...hall, count: 2 }] },
            'building "hall" has 1 slot',
            ".anyOf[1].count",
        ],
    ])("rejects a count %s everywhere, naming it", (_name, entry, message, path) => {
        const error = bootError(filesWith([hall, entry]));
        for (const place of places) {
            expect(error).toContain(`✖ ${message}\n  → at ${place}[1]${path}`);
        }
    });

    it("accepts a count up to the slots", () => {
        expect(
            bootError(
                filesWith([
                    { ...three, count: 4 },
                    { ...hall, count: 1 },
                ])
            )
        ).toBeUndefined();
    });
});

const barracks = (slots: Array<unknown>, levelRequires: Array<Array<unknown>> = []) => ({
    resources: [{ id: "ore", defaultStorage: 100 }],
    buildings: [
        {
            id: "barracks",
            startingLevel: 1,
            levels: [0, 1, 2].map((index) => level(1, { requires: levelRequires[index] ?? [] })),
            slots,
        },
    ],
});
const own = (atLevel: number, count?: number) => ({
    buildingId: "barracks",
    level: atLevel,
    ...(count !== undefined && { count }),
});

describe("count of a building's own instances", () => {
    it("lets another instance meet a level's requirement, in the game as at boot", () => {
        const files = barracks([{}, { requires: [own(2)] }], [[], [], [own(2, 2)]]);
        const gated = parseContentPack(files);
        let base = foundBase(gated, { id: "base", accountId: "a", homeWorldId: "w" }, now);
        let clock = now;
        const upgrade = (slot: number) => {
            const started = startUpgrade(
                gated,
                base,
                { id: "job", buildingId: "barracks", slot },
                clock
            );
            clock = new Date(clock.getTime() + 1_000);
            base = settle(gated, started, clock);
        };

        expect(() => upgrade(1)).toThrow(notMet);
        upgrade(0);
        expect(() => upgrade(0)).toThrow("requires 2 × building barracks level 2");
        upgrade(1);
        upgrade(1);
        upgrade(0);
        expect(base.buildings.barracks).toEqual([3, 2]);
    });

    it("counts an instance in a slot the pack no longer has", () => {
        const shrunk = parseContentPack(barracks([{}, {}], [[], [], [own(2, 2)]]));
        const founded = foundBase(shrunk, { id: "base", accountId: "a", homeWorldId: "w" }, now);
        const upgrade = (stored: Array<number>) => () =>
            startUpgrade(
                shrunk,
                { ...founded, buildings: { barracks: stored } },
                { id: "job", buildingId: "barracks", slot: 0 },
                now
            );

        expect(upgrade([2, 0])).toThrow(notMet);
        expect(upgrade([2, 0, 2])).not.toThrow();
    });
});

/** Two barracks slots whose level 2 needs both at level 2, slot 0 starting at `startingLevel`. */
const levelTwoNeedsBoth = (startingLevel: number) => {
    const files = barracks([{}, {}], [[], [own(2, 2)], []]);
    return { ...files, buildings: [{ ...files.buildings[0], startingLevel }] };
};

/** Two barracks slots whose level 3 needs one of two entries. */
const lastLevelNeedsEither = (first: unknown, second: unknown) =>
    barracks([{}, {}], [[], [], [{ anyOf: [first, second] }]]);

describe("count of a building's own instances at boot", () => {
    it("rejects slot 2 of three needing three instances", () => {
        expect(bootError(barracks([{}, {}, { requires: [own(1, 3)] }]))).toContain(
            "slot can never be built: no base reaches 3 × building barracks level 1\n" +
                "  → at buildings[0].slots[2].requires[0]"
        );
        expect(bootError(barracks([{}, {}, { requires: [own(1, 2)] }]))).toBeUndefined();
    });

    it("rejects a level needing two instances when the second needs that level first", () => {
        const error = bootError(barracks([{}, { requires: [own(3)] }], [[], [], [own(2, 2)]]));

        expect(error).toContain("→ at buildings[0].slots[1].requires[0]");
        expect(error).toContain(
            "level can never be built: no base reaches 2 × building barracks level 2\n" +
                "  → at buildings[0].levels[2].requires[0]"
        );
    });

    it("rejects a level that needs as many instances at it as there are slots", () => {
        expect(bootError(barracks([{}, {}], [[], [own(2, 2)]]))).toContain(
            "→ at buildings[0].levels[1].requires[0]"
        );
        expect(bootError(barracks([{}, {}], [[], [own(1, 2)]]))).toBeUndefined();
    });

    it("counts startingLevel on slot 0 only", () => {
        const startsHigh = (slots: Array<unknown>) => {
            const files = barracks(slots, [[], [], [own(2, 2)]]);
            return { ...files, buildings: [{ ...files.buildings[0], startingLevel: 2 }] };
        };

        expect(bootError(startsHigh([{}, { requires: [own(2)] }]))).toBeUndefined();
        expect(bootError(startsHigh([{}, { requires: [own(3)] }]))).toContain(
            "→ at buildings[0].slots[1].requires[0]"
        );
        expect(bootError(startsHigh([{}, { requires: [own(2, 2)] }]))).toContain(
            "→ at buildings[0].slots[1].requires[0]"
        );
    });

    it("rejects a level that slot 0 starts past but no other slot can reach", () => {
        // Level 2 needs two instances at 2: slot 0 may start at 2, but slot 1 stays at 1.
        for (const startingLevel of [0, 1, 2]) {
            expect(bootError(levelTwoNeedsBoth(startingLevel))).toContain(
                "level can never be built: no base reaches 2 × building barracks level 2\n" +
                    "  → at buildings[0].levels[1].requires[0]"
            );
        }
        expect(bootError(levelTwoNeedsBoth(3))).toContain(
            "→ at buildings[0].levels[1].requires[0]"
        );
    });

    it("needs only one option of an anyOf to be reachable", () => {
        expect(bootError(lastLevelNeedsEither(own(3, 2), own(2, 2)))).toBeUndefined();
        expect(bootError(lastLevelNeedsEither(own(3, 2), own(3)))).toContain(
            "→ at buildings[0].levels[2].requires[0]"
        );
    });
});
