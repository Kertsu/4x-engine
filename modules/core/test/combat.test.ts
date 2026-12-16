import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { DomainError, parseContentPack, resolveCombat } from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const pack = parseContentPack({
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    classDamage: load("classDamage.json"),
});
const noTable = parseContentPack({ ...files(), classDamage: undefined });
function files() {
    return {
        resources: load("resources.json"),
        buildings: load("buildings.json"),
        units: load("units.json"),
    };
}
/** A pack of identical fighters (hp 10, atk 10) that differ only in speed. */
const racers = parseContentPack({
    ...files(),
    units: [0, 5, 5].map((speed, i) => ({
        id: `r${i}`,
        trainSeconds: 1,
        trainedIn: "storehouse",
        stats: { hp: 10, atk: 10, speed },
    })),
});
const harmless = [{ stat: "atk", percent: -100 }] as const;
const cycle = [
    ["unit-a", "unit-c"],
    ["unit-c", "unit-b"],
    ["unit-b", "unit-a"],
] as const;
/** `from` attacks a much larger `to` that deals no damage back. */
const oneSided = (p: typeof pack, from: string, to: string) =>
    resolveCombat(p, { [from]: 2 }, { [to]: 50 }, { defender: [...harmless] });

const code = (fn: () => unknown): string => {
    try {
        fn();
        return "none";
    } catch (e) {
        return e instanceof DomainError ? e.code : "other";
    }
};

describe("resolveCombat", () => {
    it("ends an even fight in a draw with equal losses", () => {
        const r = resolveCombat(pack, { "unit-a": 10 }, { "unit-a": 10 });
        expect(r.winner).toBe("draw");
        expect(r.attackerLosses).toEqual(r.defenderLosses);
    });

    it("lets an overwhelming army win with light losses", () => {
        const r = resolveCombat(pack, { "unit-a": 100 }, { "unit-a": 5 });
        expect(r.winner).toBe("attacker");
        expect(r.defenderLosses).toEqual({ "unit-a": 5 });
        expect(r.attackerLosses["unit-a"]).toBeLessThanOrEqual(4);
        expect(r.rounds).toBe(1);
    });

    it("spreads losses over mixed unit types and honours def", () => {
        // No class table, so only def explains the difference.
        const r = resolveCombat(noTable, { "unit-a": 20 }, { "unit-a": 10, "unit-b": 10 });
        expect(r.winner).toBe("defender");
        expect(r.attackerLosses).toEqual({ "unit-a": 20 });
        // unit-b is tougher and has def, so it loses fewer than unit-a.
        expect(r.defenderLosses["unit-b"]).toBeLessThan(r.defenderLosses["unit-a"]);
    });

    it("handles empty armies", () => {
        expect(resolveCombat(pack, {}, {})).toEqual({
            winner: "draw",
            rounds: 0,
            attackerLosses: {},
            defenderLosses: {},
        });
        const r = resolveCombat(pack, { "unit-a": 3 }, { "unit-b": 0 });
        expect(r.winner).toBe("attacker");
        expect(r.attackerLosses).toEqual({ "unit-a": 0 });
        expect(resolveCombat(pack, {}, { "unit-a": 1 }).winner).toBe("defender");
    });

    it("is deterministic", () => {
        const army = { "unit-a": 17, "unit-b": 4 };
        expect(resolveCombat(pack, army, { "unit-b": 9 })).toEqual(
            resolveCombat(pack, army, { "unit-b": 9 })
        );
    });

    it("rejects units without stats and bad counts", () => {
        const bare = parseContentPack({
            resources: load("resources.json"),
            buildings: load("buildings.json"),
            units: [{ id: "x", trainSeconds: 1, trainedIn: "storehouse" }],
        });
        expect(code(() => resolveCombat(bare, { x: 1 }, {}))).toBe("UNIT_CANNOT_FIGHT");
        expect(code(() => resolveCombat(pack, { nope: 1 }, {}))).toBe("UNIT_CANNOT_FIGHT");
        expect(code(() => resolveCombat(pack, { "unit-a": 1.5 }, {}))).toBe("INVALID_COUNT");
        expect(
            code(() =>
                resolveCombat(
                    pack,
                    { "unit-a": 1 },
                    {},
                    {
                        attacker: [{ stat: "hp", percent: -100 }],
                    }
                )
            )
        ).toBe("INVALID_MODIFIER");
    });

    it("lets the faster side strike first, and a wiped-out stack deals no damage", () => {
        const r = resolveCombat(racers, { r0: 1 }, { r1: 1 });
        expect(r).toMatchObject({ winner: "defender", rounds: 1, defenderLosses: { r1: 0 } });
        expect(resolveCombat(racers, { r1: 1 }, { r0: 1 }).winner).toBe("attacker");
    });

    it("makes equal speeds strike simultaneously", () => {
        const r = resolveCombat(racers, { r1: 1 }, { r2: 1 });
        expect(r).toMatchObject({
            winner: "draw",
            attackerLosses: { r1: 1 },
            defenderLosses: { r2: 1 },
        });
    });

    it("lets a speed modifier change who strikes first", () => {
        const fast = { attacker: [{ stat: "speed", percent: 100 }] } as const;
        expect(resolveCombat(racers, { r1: 1 }, { r2: 1 }, fast).winner).toBe("attacker");
    });

    it("applies class damage multipliers in a cycle", () => {
        // a beats c, c beats b, b beats a: each deals 1.5x to the next.
        for (const [from, to] of cycle) {
            expect(oneSided(pack, from, to).defenderLosses[to]).toBeGreaterThan(
                oneSided(noTable, from, to).defenderLosses[to] ?? 0
            );
        }
    });

    it("treats a missing class entry as 1.0", () => {
        // The reverse edges (c -> a, b -> c, a -> b) are not in the table.
        for (const [to, from] of cycle) {
            expect(oneSided(pack, from, to)).toEqual(oneSided(noTable, from, to));
        }
    });

    it("applies attack-only and defend-only modifiers only in that role", () => {
        const unmodified = resolveCombat(pack, { "unit-a": 10 }, { "unit-a": 10 });
        const atk = { stat: "atk", percent: 50, when: "attacking" } as const;
        const def = { stat: "def", percent: 50, when: "defending" } as const;
        // Wrong role: no effect.
        expect(
            resolveCombat(pack, { "unit-a": 10 }, { "unit-a": 10 }, { defender: [atk] })
        ).toEqual(unmodified);
        expect(resolveCombat(pack, { "unit-b": 5 }, { "unit-b": 5 }, { attacker: [def] })).toEqual(
            resolveCombat(pack, { "unit-b": 5 }, { "unit-b": 5 })
        );
        // Right role: the side wins.
        expect(
            resolveCombat(pack, { "unit-a": 10 }, { "unit-a": 10 }, { attacker: [atk] }).winner
        ).toBe("attacker");
        expect(
            resolveCombat(pack, { "unit-b": 5 }, { "unit-b": 5 }, { defender: [def] }).winner
        ).toBe("defender");
    });

    it("applies class-scoped modifiers only to that class", () => {
        const classBHp = { attacker: [{ stat: "hp", percent: 100, class: "class-b" }] } as const;
        const classAOnly = resolveCombat(pack, { "unit-a": 10 }, { "unit-a": 10 });
        expect(resolveCombat(pack, { "unit-a": 10 }, { "unit-a": 10 }, classBHp)).toEqual(
            classAOnly
        );
        const mixed = { "unit-a": 10, "unit-b": 4 };
        expect(resolveCombat(pack, mixed, mixed, classBHp).winner).toBe("attacker");
    });
});

const parse = (classDamage: unknown) => code(() => parseContentPack({ ...files(), classDamage }));

describe("rally combat", () => {
    it("splits damage across owners of the same unit without merging their stacks", () => {
        const fight = resolveCombat(
            racers,
            {
                leaderColonyId: "leader",
                participants: {
                    leader: { army: { r0: 1 } },
                    joiner: { army: { r0: 2 } },
                },
            },
            { r1: 2 }
        );

        expect(fight).toEqual({
            winner: "attacker",
            rounds: 1,
            attackerLossesByOwner: { leader: { r0: 0 }, joiner: { r0: 1 } },
            defenderLosses: { r1: 2 },
        });
    });

    it("shares only the leader's rallying modifiers with attacking stacks", () => {
        const fight = resolveCombat(
            racers,
            {
                leaderColonyId: "leader",
                participants: {
                    leader: {
                        army: { r1: 1 },
                        modifiers: [{ stat: "speed", percent: 100, when: "rallying" }],
                    },
                    joiner: {
                        army: { r1: 1 },
                        modifiers: [{ stat: "atk", percent: -100, when: "rallying" }],
                    },
                },
            },
            { r2: 3 },
            { defender: [{ stat: "atk", percent: 100, when: "rallying" }] }
        );

        expect(fight).toEqual({
            winner: "attacker",
            rounds: 2,
            attackerLossesByOwner: { leader: { r1: 0 }, joiner: { r1: 0 } },
            defenderLosses: { r2: 3 },
        });
    });

    it("uses a pack's rallying modifiers even in a solo rally, but not in a normal fight", () => {
        const rallyPack = parseContentPack({
            ...files(),
            units: racers.units,
            roles: [
                {
                    id: "leader-role",
                    modifiers: [{ stat: "speed", percent: 100, when: "rallying" }],
                },
            ],
        });
        const modifiers = rallyPack.roles[0].modifiers;

        expect(resolveCombat(rallyPack, { r1: 1 }, { r2: 1 }, { attacker: modifiers }).winner).toBe(
            "draw"
        );
        expect(resolveCombat(rallyPack, { r1: 1 }, { r2: 1 }, { defender: modifiers }).winner).toBe(
            "draw"
        );
        expect(
            resolveCombat(
                rallyPack,
                {
                    leaderColonyId: "leader",
                    participants: { leader: { army: { r1: 1 }, modifiers } },
                },
                { r2: 1 }
            ).winner
        ).toBe("attacker");
    });

    it("keeps attacking and always modifiers on their owner's stack", () => {
        const fight = resolveCombat(
            racers,
            {
                leaderColonyId: "leader",
                participants: {
                    leader: {
                        army: { r1: 1 },
                        modifiers: [{ stat: "speed", percent: 100, when: "always" }],
                    },
                    joiner: {
                        army: { r1: 1 },
                        modifiers: [
                            { stat: "atk", percent: 100, when: "attacking" },
                            { stat: "speed", percent: 100, when: "defending" },
                        ],
                    },
                },
            },
            { r2: 3 }
        );

        expect(fight).toEqual({
            winner: "draw",
            rounds: 1,
            attackerLossesByOwner: { leader: { r1: 1 }, joiner: { r1: 1 } },
            defenderLosses: { r2: 3 },
        });
    });

    it("uses class damage on each owner's stack", () => {
        const rally = {
            leaderColonyId: "leader",
            participants: {
                leader: { army: { "unit-a": 1 } },
                joiner: { army: { "unit-a": 1 } },
            },
        };

        expect(resolveCombat(pack, rally, { "unit-c": 1 }).rounds).toBe(1);
        expect(resolveCombat(noTable, rally, { "unit-c": 1 }).rounds).toBe(2);
    });

    it("rejects a rally without its designated leader", () => {
        expect(
            code(() =>
                resolveCombat(
                    racers,
                    { leaderColonyId: "leader", participants: { joiner: { army: { r1: 1 } } } },
                    { r2: 1 }
                )
            )
        ).toBe("RALLY_LEADER_MISSING");
    });
});

describe("garrison combat", () => {
    it("splits damage across defenders of the same unit in deterministic owner order", () => {
        const host = { army: { r0: 1 } };
        const ally = { army: { r0: 2 } };
        const fight = resolveCombat(
            racers,
            { r1: 2 },
            {
                hostColonyId: "host",
                participants: { host, ally },
            }
        );

        expect(fight).toEqual({
            winner: "defender",
            rounds: 1,
            attackerLosses: { r1: 2 },
            defenderLossesByOwner: { ally: { r0: 1 }, host: { r0: 0 } },
        });
        expect(Object.keys(fight.defenderLossesByOwner)).toEqual(["ally", "host"]);
        expect(
            resolveCombat(
                racers,
                { r1: 2 },
                {
                    hostColonyId: "host",
                    participants: { ally, host },
                }
            )
        ).toEqual(fight);
    });

    it("uses only the host's garrisoning bonuses, with class filters, in a rally fight", () => {
        const garrisonPack = parseContentPack({
            ...files(),
            units: racers.units.map((unit) => ({
                ...unit,
                class: unit.id === "r1" ? "guard" : "other",
            })),
            roles: [
                {
                    id: "host-role",
                    modifiers: [
                        { stat: "speed", percent: 100, when: "garrisoning" },
                        { stat: "atk", percent: -100, class: "other", when: "garrisoning" },
                    ],
                },
                {
                    id: "rally-role",
                    modifiers: [
                        { stat: "speed", percent: 100, when: "rallying" },
                        { stat: "speed", percent: 200, when: "garrisoning" },
                    ],
                },
            ],
        });

        const fight = resolveCombat(
            garrisonPack,
            {
                leaderColonyId: "leader",
                participants: {
                    leader: { army: { r2: 1 }, modifiers: garrisonPack.roles[1].modifiers },
                    joiner: { army: { r2: 2 } },
                },
            },
            {
                hostColonyId: "host",
                participants: {
                    host: { army: { r1: 1 }, modifiers: garrisonPack.roles[0].modifiers },
                    ally: {
                        army: { r1: 1 },
                        modifiers: [{ stat: "atk", percent: -100, when: "garrisoning" }],
                    },
                },
            }
        );

        expect(fight).toEqual({
            winner: "attacker",
            rounds: 1,
            attackerLossesByOwner: { joiner: { r2: 1 }, leader: { r2: 0 } },
            defenderLossesByOwner: { ally: { r1: 1 }, host: { r1: 1 } },
        });
    });

    it.each([undefined, "always"] as const)("keeps owner bonuses local (when: %s)", (when) => {
        const fight = resolveCombat(
            racers,
            { r2: 3 },
            {
                hostColonyId: "host",
                participants: {
                    host: {
                        army: { r1: 1 },
                        modifiers: [{ stat: "speed", percent: 100, when }],
                    },
                    ally: {
                        army: { r1: 1 },
                        modifiers: [
                            { stat: "atk", percent: 100, when: "defending" },
                            { stat: "speed", percent: 100, when: "attacking" },
                            { stat: "speed", percent: 100, when: "rallying" },
                        ],
                    },
                },
            }
        );

        expect(fight).toEqual({
            winner: "draw",
            rounds: 1,
            attackerLosses: { r2: 3 },
            defenderLossesByOwner: { ally: { r1: 1 }, host: { r1: 1 } },
        });
    });

    it("applies garrisoning in a host-only garrison but not to either plain army", () => {
        const modifiers = [{ stat: "speed", percent: 100, when: "garrisoning" }] as const;
        const attacker = { r1: 1 };
        const defender = { r2: 1 };
        const ordinaryFight = resolveCombat(racers, attacker, defender);

        expect(resolveCombat(racers, attacker, defender, { attacker: [...modifiers] })).toEqual(
            ordinaryFight
        );
        expect(resolveCombat(racers, attacker, defender, { defender: [...modifiers] })).toEqual(
            ordinaryFight
        );
        expect(
            resolveCombat(
                racers,
                attacker,
                { hostColonyId: "host", participants: { host: { army: defender, modifiers } } },
                { attacker: [...modifiers] }
            )
        ).toEqual({
            winner: "defender",
            rounds: 1,
            attackerLosses: { r1: 1 },
            defenderLossesByOwner: { host: { r2: 0 } },
        });
    });

    it("shares the host's bonuses even when only allies field troops", () => {
        const fight = resolveCombat(
            racers,
            { r1: 1 },
            {
                hostColonyId: "host",
                participants: {
                    host: {
                        army: {},
                        modifiers: [{ stat: "speed", percent: 100, when: "garrisoning" }],
                    },
                    ally: { army: { r2: 1 } },
                },
            }
        );

        expect(fight.winner).toBe("defender");
        expect(fight.defenderLossesByOwner).toEqual({ ally: { r2: 0 }, host: {} });
    });

    it("rejects a garrison without its designated host", () => {
        expect(
            code(() =>
                resolveCombat(
                    racers,
                    { r1: 1 },
                    { hostColonyId: "host", participants: { ally: { army: { r2: 1 } } } }
                )
            )
        ).toBe("GARRISON_HOST_MISSING");
    });
});

describe("classDamage validation", () => {
    it("accepts known classes and rejects unknown ones or bad multipliers", () => {
        expect(parse({ "class-a": { "class-b": 2 } })).toBe("none");
        expect(parse({ ghost: { "class-b": 2 } })).toBe("INVALID_CONTENT_PACK");
        expect(parse({ "class-a": { ghost: 2 } })).toBe("INVALID_CONTENT_PACK");
        expect(parse({ "class-a": { "class-b": -1 } })).toBe("INVALID_CONTENT_PACK");
    });
});
