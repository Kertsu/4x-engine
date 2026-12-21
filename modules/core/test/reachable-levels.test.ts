import { describe, expect, it } from "vitest";

import { parseContentPack } from "../src/index.js";

type Entry =
    | { buildingId: string; level: number; count?: number }
    | { researchId: string; level: number };
type Requirement = Entry | { anyOf: Array<Entry> };
type Building = {
    id: string;
    startingLevel: number;
    levels: Array<{ buildSeconds: number; requires: Array<Requirement> }>;
    slots?: Array<{ requires: Array<Requirement> }>;
};
type Research = {
    id: string;
    levels: Array<{ researchSeconds: number; requires: Array<Requirement> }>;
};
type Pack = { buildings: Array<Building>; research: Array<Research> };

/** A small seeded generator, so a failure can be run again (mulberry32). */
function randomSource(seed: number) {
    let state = seed;
    const next = () => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    };
    return {
        below: (limit: number) => Math.floor(next() * limit),
        chance: (p: number) => next() < p,
    };
}

/**
 * A pack of up to three buildings and two research, with five slots and three levels at most, and
 * requirements on anything, up to one level above the last and as many instances as there are slots.
 */
function randomPack(seed: number): Pack {
    const random = randomSource(seed);
    const buildingCount = 1 + random.below(3);
    const shapes = Array.from({ length: buildingCount }, () => ({
        levels: 1 + random.below(3),
        slots: random.chance(0.3) ? undefined : 1 + random.below(3),
    }));
    // Keep the search small: five slots in all.
    while (shapes.reduce((sum, shape) => sum + (shape.slots ?? 1), 0) > 5) {
        const shape = shapes.find((candidate) => (candidate.slots ?? 1) > 1)!;
        shape.slots = shape.slots! - 1;
    }
    const researchLevels = Array.from({ length: random.below(3) }, () => 1 + random.below(2));

    const entry = (): Entry => {
        if (researchLevels.length > 0 && random.chance(0.25)) {
            const index = random.below(researchLevels.length);
            return { researchId: `r${index}`, level: 1 + random.below(researchLevels[index] + 1) };
        }
        const index = random.below(buildingCount);
        const shape = shapes[index];
        const count = 1 + random.below(shape.slots ?? 1);
        return {
            buildingId: `b${index}`,
            level: 1 + random.below(shape.levels + 1),
            ...((count > 1 || random.chance(0.2)) && { count }),
        };
    };
    const requires = (chance: number): Array<Requirement> =>
        Array.from({ length: random.chance(chance) ? 1 + random.below(2) : 0 }, () =>
            random.chance(0.25) ? { anyOf: [entry(), entry()] } : entry()
        );

    return {
        buildings: shapes.map((shape, index) => ({
            id: `b${index}`,
            startingLevel: random.chance(0.5) ? 1 + random.below(shape.levels) : 0,
            levels: Array.from({ length: shape.levels }, (_, level) => ({
                buildSeconds: 1,
                requires: requires(level === 0 ? 0.3 : 0.5),
            })),
            ...(shape.slots !== undefined && {
                slots: Array.from({ length: shape.slots }, () => ({ requires: requires(0.4) })),
            }),
        })),
        research: researchLevels.map((levels, index) => ({
            id: `r${index}`,
            levels: Array.from({ length: levels }, () => ({
                researchSeconds: 1,
                requires: requires(0.5),
            })),
        })),
    };
}

/**
 * Every state a base founded with `pack` can get to, one upgrade at a time, found by trying them
 * all; for each building the highest level of every slot ever seen, and for each research its own.
 * Written apart from the engine, so the two can disagree.
 */
function bruteForce(pack: Pack) {
    type State = { buildings: Array<Array<number>>; research: Array<number> };
    const met = (state: State, requirement: Requirement): boolean => {
        if ("anyOf" in requirement) {
            return requirement.anyOf.some((option) => met(state, option));
        }
        if ("researchId" in requirement) {
            return state.research[Number(requirement.researchId.slice(1))] >= requirement.level;
        }
        const instances = state.buildings[Number(requirement.buildingId.slice(1))];
        const reached = instances.filter((level) => level >= requirement.level).length;
        return reached >= (requirement.count ?? 1);
    };
    const allMet = (state: State, requires: Array<Requirement>) =>
        requires.every((requirement) => met(state, requirement));

    const start: State = {
        buildings: pack.buildings.map((building) =>
            Array.from({ length: building.slots?.length ?? 1 }, (_, slot) =>
                slot === 0 ? building.startingLevel : 0
            )
        ),
        research: pack.research.map(() => 0),
    };
    const highest = structuredClone(start);
    const seen = new Set([JSON.stringify(start)]);
    const waiting = [start];

    for (let state = waiting.pop(); state; state = waiting.pop()) {
        const next: Array<State> = [];
        pack.buildings.forEach((building, index) => {
            state.buildings[index].forEach((level, slot) => {
                if (level >= building.levels.length) {
                    return;
                }
                const requires =
                    level === 0
                        ? [
                              ...(building.slots?.[slot].requires ?? []),
                              ...building.levels[0].requires,
                          ]
                        : building.levels[level].requires;
                if (allMet(state, requires)) {
                    const raised = structuredClone(state);
                    raised.buildings[index][slot] += 1;
                    next.push(raised);
                }
            });
        });
        pack.research.forEach((research, index) => {
            const level = state.research[index];
            if (level < research.levels.length && allMet(state, research.levels[level].requires)) {
                const raised = structuredClone(state);
                raised.research[index] += 1;
                next.push(raised);
            }
        });
        for (const raised of next) {
            const key = JSON.stringify(raised);
            if (!seen.has(key)) {
                seen.add(key);
                waiting.push(raised);
                raised.buildings.forEach((levels, index) =>
                    levels.forEach((level, slot) => {
                        highest.buildings[index][slot] = Math.max(
                            highest.buildings[index][slot],
                            level
                        );
                    })
                );
                raised.research.forEach((level, index) => {
                    highest.research[index] = Math.max(highest.research[index], level);
                });
            }
        }
    }

    return highest;
}

/** The message `parseContentPack` fails with, or undefined for a valid pack. */
function bootError(pack: Pack) {
    try {
        parseContentPack({ resources: [{ id: "ore", defaultStorage: 100 }], ...pack });
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    return undefined;
}

describe("levels that can never be built", () => {
    it("are refused exactly when trying every order of upgrades finds them unreachable", () => {
        const verdicts = { accepted: 0, refused: 0 };

        for (let seed = 1; seed <= 3000; seed += 1) {
            const pack = randomPack(seed);
            const highest = bruteForce(pack);
            const error = bootError(pack);
            const context = `seed ${seed}: ${JSON.stringify(pack)}\n${error}`;

            // Where each slot and research stops short of its last level: `prefix@level`.
            const expected = new Set<string>();
            pack.buildings.forEach((building, index) => {
                highest.buildings[index].forEach((level, slot) => {
                    if (level < building.levels.length) {
                        expected.add(`buildings[${index}] slot ${slot}@${level}`);
                    }
                });
            });
            pack.research.forEach((research, index) => {
                if (highest.research[index] < research.levels.length) {
                    expected.add(`research[${index}]@${highest.research[index]}`);
                }
            });

            if (expected.size === 0) {
                verdicts.accepted += 1;
                expect(error, context).toBeUndefined();
                continue;
            }
            verdicts.refused += 1;
            expect(error, context).toBeDefined();
            const reported = [...error!.matchAll(/→ at (\S+)/g)].map(([, path]) => path);
            // Each place that stops is reported at its next upgrade: a level's requires, or for an
            // unbuilt slot its own requires or level 1's.
            for (const thing of expected) {
                const [, owner, slot, level] = /^(\S+?)(?: slot (\d+))?@(\d+)$/.exec(thing)!;
                const found = reported.some(
                    (path) =>
                        path.startsWith(`${owner}.levels[${level}].requires[`) ||
                        (level === "0" && path.startsWith(`${owner}.slots[${slot}].requires[`))
                );
                expect(found, `${thing} not reported; ${context}`).toBe(true);
            }
            // Nothing reachable is reported: every path belongs to a place that stops there.
            for (const path of reported) {
                const level = /^(buildings|research)\[(\d+)\]\.levels\[(\d+)\]/.exec(path);
                const slot = /^buildings\[(\d+)\]\.slots\[(\d+)\]/.exec(path);
                const known =
                    (level &&
                        [...expected].some(
                            (thing) =>
                                thing.startsWith(`${level[1]}[${level[2]}]`) &&
                                thing.endsWith(`@${level[3]}`)
                        )) ||
                    (slot && expected.has(`buildings[${slot[1]}] slot ${slot[2]}@0`));
                expect(known, `${path} reported; ${context}`).toBeTruthy();
            }
        }

        // Both answers come up often enough for the comparison to mean something.
        expect(verdicts.accepted).toBeGreaterThan(500);
        expect(verdicts.refused).toBeGreaterThan(500);
        // About 2 s on an idle machine and up to 10 s on a busy one; the packs where only slot 0
        // starts past a level are a few in a thousand, so fewer packs would miss them.
    }, 60_000);

    it("are found quickly in a big pack", () => {
        // 200 buildings of 5 slots and 50 levels, each level needing every slot of the building
        // after it one level lower, and 100 research of 30 levels needing the buildings: the
        // last building has to rise first, one level at a time.
        const buildingCount = 200;
        const buildings = Array.from({ length: buildingCount }, (_building, index) => ({
            id: `b${index}`,
            startingLevel: 1,
            levels: Array.from({ length: 50 }, (_, level) => ({
                buildSeconds: 1,
                requires:
                    index + 1 < buildingCount && level > 0
                        ? [{ buildingId: `b${index + 1}`, level, count: 5 }]
                        : [],
            })),
            slots: Array.from({ length: 5 }, () => ({})),
        }));
        const research = Array.from({ length: 100 }, (_research, index) => ({
            id: `r${index}`,
            levels: Array.from({ length: 30 }, (_, level) => ({
                researchSeconds: 1,
                requires: [
                    {
                        anyOf: [
                            { buildingId: `b${index}`, level: level + 1, count: 5 },
                            { researchId: `r${(index + 1) % 100}`, level: level + 1 },
                        ],
                    },
                ],
            })),
        }));

        const startedAt = performance.now();
        expect(bootError({ buildings, research })).toBeUndefined();
        // The last level of the first building now needs itself, as the last thing to fail.
        buildings[0].levels[49].requires = [{ buildingId: "b0", level: 50, count: 1 }];
        expect(bootError({ buildings, research })).toContain("→ at buildings[0].levels[49]");
        expect(performance.now() - startedAt).toBeLessThan(2_000);
    });
});
