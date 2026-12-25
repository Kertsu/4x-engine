import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    attackLandedAt,
    claimEventTier,
    emptyProgress,
    finalizesAt,
    freezesAt,
    frozenClaimEndsAt,
    isFreezeDue,
    historyEndsAt,
    lastRewardedRank,
    rankPrizes,
    rankRewardOf,
    eventState,
    eventStatus,
    foundBase,
    nodeArrivalOf,
    parseContentPack,
    recordFact,
    scoreFact,
    settleWith,
    startGather,
    startAttack,
    startMarch,
    scheduleWindow,
    type Base,
    type EventRule,
    type EventTemplate,
    type EventWindow,
    type Fact,
    type NodeArrival,
    type SettleSources,
} from "../src/index.js";
import { settleWithHunts as settle } from "./spawn-landings.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
    research: load("research.json"),
    roles: load("roles.json"),
    events: load("events.json"),
    map: { ...load("map.json"), baseSize: 1 },
};
const pack = parseContentPack(files);

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const window = (id: string, templateId: string, startsAt: Date, endsAt: Date): EventWindow => ({
    id,
    templateId,
    startsAt,
    endsAt,
    createdAt: t0,
    worldIds: null,
});
const job = (endsAt: Date) => ({ id: "job", startedAt: t0, endsAt });
const withWindows = (base: Base, ...windows: Array<EventWindow>): Base => ({
    ...base,
    events: windows.map(emptyProgress),
});
const base = (units: Record<string, number> = { "unit-a": 2 }): Base => ({
    ...foundBase(pack, { id: "a", accountId: "a", homeWorldId: "world" }, t0),
    position: { x: 6, y: 4 },
    units,
});
const rows = (c: Base): Array<NodeArrival> =>
    c.marches.filter((m) => m.nodeId).map((m) => nodeArrivalOf(c.id, m));
/** `amount` of `resourceId` gathered at 100 by a base of `world` in no alliance. */
const gathered = (amount: number, resourceId = "beta", nodeLevel = 1): Fact => ({
    kind: "resource.gathered",
    occurredAt: at(100),
    allianceId: null,
    worldId: "world",
    attributes: { resourceId, amount, nodeLevel },
});
/** 200 beta gathered at 100 by a base in `allianceId`. */
const fact = (allianceId: string | null): Fact => ({ ...gathered(200), allianceId });
const template = (rules: Array<Omit<EventRule, "scopes">>): EventTemplate => ({
    id: "t",
    durationSeconds: 60,
    claimSeconds: 0,
    requires: [],
    scopes: {},
    rules: rules.map((rule) => ({ scopes: {}, ...rule })),
    tiers: [],
    allianceTiers: [],
    settleSeconds: 0,
    rankRewards: { personal: [], alliance: [] },
});

/** Parses the fixture pack with one event whose only rule is `rule`. */
const withRule = (rule: object) => () =>
    parseContentPack({
        ...files,
        events: [{ id: "x", durationSeconds: 60, rules: [rule] }],
    });

/** Parses the fixture pack with one event paying `personal` rank rewards. */
const ranked = (personal: Array<object>) => () =>
    parseContentPack({
        ...files,
        events: [
            {
                id: "x",
                durationSeconds: 60,
                rules: [{ on: "resource.gathered", points: 1 }],
                rankRewards: { personal },
            },
        ],
    });

describe("event templates", () => {
    it("validates rules against the fact kind's attributes at boot", () => {
        expect(withRule({ on: "unit.dreamed", points: 1 })).toThrow(
            'unknown fact kind "unit.dreamed"'
        );
        expect(withRule({ on: "resource.gathered", where: { colour: "red" }, points: 1 })).toThrow(
            '"colour" is not an attribute of resource.gathered'
        );
        expect(withRule({ on: "resource.gathered", where: { amount: "lots" }, points: 1 })).toThrow(
            "amount is a number"
        );
        expect(
            withRule({ on: "resource.gathered", where: { resourceId: { min: 1 } }, points: 1 })
        ).toThrow("resourceId is a string");
        expect(
            withRule({ on: "resource.gathered", points: { per: "resourceId", points: 1 } })
        ).toThrow("per must name a number attribute");
    });

    it("rejects unknown ids in requires and rewards, and tiers out of order", () => {
        expect(() =>
            parseContentPack({
                ...files,
                events: [
                    {
                        id: "x",
                        durationSeconds: 60,
                        requires: [{ buildingId: "nope", level: 1 }],
                        rules: [{ on: "resource.gathered", points: 1 }],
                        tiers: [
                            { points: 5, reward: { resources: { gold: 1 } } },
                            { points: 5, reward: { items: { "crate-alpha": 1 } } },
                        ],
                    },
                ],
            })
        ).toThrow(
            /unknown building "nope"[\s\S]*tier points must rise[\s\S]*unknown resource "gold"/
        );
    });

    it("defaults claimSeconds to 0 and node levels to 1", () => {
        expect(pack.events.find((e) => e.id === "storehouse-gathering")?.claimSeconds).toBe(0);
        expect(pack.map.nodes[0].level).toBe(1);
    });
});

describe("scoring a fact", () => {
    it("adds every matching rule: exact, one-of and range filters, flat and per points", () => {
        const t = template([
            { on: "resource.gathered", where: { resourceId: "beta" }, points: 2 },
            { on: "resource.gathered", where: { resourceId: ["alpha", "beta"] }, points: 3 },
            { on: "resource.gathered", where: { nodeLevel: { min: 2, max: 3 } }, points: 100 },
            {
                on: "resource.gathered",
                where: { amount: { min: 50 } },
                points: { per: "amount", each: 30, points: 7 },
            },
        ]);
        // 2 + 3 + floor(95 / 30) × 7 = 26; level 1 misses the range.
        expect(scoreFact(t, gathered(95))).toBe(26);
        expect(scoreFact(t, gathered(95, "beta", 3))).toBe(126);
        expect(scoreFact(t, gathered(40, "alpha"))).toBe(3);
        expect(scoreFact(t, { ...gathered(40), kind: "other" })).toBe(0);
    });

    it("floors per fact, with no carry between facts", () => {
        const t = template([
            { on: "resource.gathered", where: {}, points: { per: "amount", each: 10, points: 1 } },
        ]);
        expect(scoreFact(t, gathered(19))).toBe(1);
    });

    it("counts only in windows containing occurredAt, and only when requires are met then", () => {
        const c = withWindows(
            base(),
            window("w1", "gather-sprint", at(0), at(100)),
            window("w2", "gather-sprint", at(100), at(200)),
            window("w3", "storehouse-gathering", at(0), at(200))
        );
        // At 100 the fact falls in w2, not w1 ([startsAt, endsAt)); w3 needs a storehouse.
        const scored = recordFact(pack, c, gathered(200));
        expect(scored.events.map((e) => e.points)).toEqual([0, 25, 0]);
        const built = recordFact(
            pack,
            { ...c, buildings: { ...c.buildings, storehouse: [1] } },
            gathered(200)
        );
        expect(built.events.map((e) => e.points)).toEqual([0, 25, 1]);
    });

    it("keeps when each scope's points last rose, for ranking ties", () => {
        const w = window("w", "gather-sprint", at(0), at(3600));
        const scored = recordFact(pack, withWindows(base(), w), {
            ...gathered(200),
            allianceId: "x",
            worldId: "red",
        });
        expect(scored.events[0]).toMatchObject({
            reachedAt: at(100),
            allianceReachedAt: { x: at(100) },
            worldReachedAt: { red: at(100) },
        });

        // A later fact moves the time only in the scopes it scores in: nodeLevel 1 alone is
        // worth 5 personal points and none for the alliance.
        const later = recordFact(pack, scored, {
            ...gathered(5),
            occurredAt: at(200),
            allianceId: "x",
            worldId: "red",
        });
        expect(later.events[0]).toMatchObject({
            points: 30,
            reachedAt: at(200),
            allianceReachedAt: { x: at(100) },
            worldReachedAt: { red: at(200) },
        });
    });
});

describe("events at settle", () => {
    it("scores resource.gathered when the march comes home, in the window then", () => {
        // Gathers 200 beta, home at 320.
        const sent = startGather(pack, base(), { id: "m1", nodeId: "node-1" }, { "unit-a": 2 }, t0);
        const c = withWindows(
            sent,
            window("before", "gather-sprint", at(0), at(320)),
            window("during", "gather-sprint", at(300), at(4000))
        );
        const home = settle(pack, c, at(400), { nodeArrivals: rows(c) });
        expect(home.events.map((e) => e.points)).toEqual([0, 25]);
    });

    it("delivers reached, unclaimed tiers once at endsAt + claimSeconds and files a report", () => {
        const c = withWindows(base(), window("w", "gather-sprint", at(0), at(3600)));
        const scored = recordFact(pack, c, gathered(200));
        const claimed = claimEventTier(pack, scored, scored.events[0].window, 0, at(200));
        expect(claimed.base.resources.alpha).toBe(c.resources.alpha + 50);

        // Still claimable until 4200: nothing delivered yet.
        expect(settle(pack, claimed.base, at(4199)).events[0].delivered).toBe(false);
        const done = settle(pack, claimed.base, at(4200));
        expect(done.events[0]).toMatchObject({
            delivered: true,
            claims: [
                { scope: "personal", tier: 0, credit: { resources: { alpha: 50 } } },
                { scope: "personal", tier: 1, credit: { items: { "speedup-1m": 2 } } },
            ],
        });
        expect(done.items["speedup-1m"]).toBe(2);
        expect(done.reports.at(-1)).toMatchObject({
            id: "event:w",
            type: "event.rewarded",
            at: at(4200),
            payload: { eventId: "w", templateId: "gather-sprint", points: 25, tiers: [1] },
        });
        const again = settle(pack, done, at(9000));
        expect(again.reports).toEqual(done.reports);
        expect(again.resources.alpha).toBe(done.resources.alpha);
    });
});

describe("claiming a tier", () => {
    const c = recordFact(
        pack,
        withWindows(base(), window("w", "gather-sprint", at(0), at(3600))),
        gathered(100)
    );
    const w = c.events[0].window;

    it("refuses tiers not reached, claimed twice, or outside the claim period", () => {
        expect(c.events[0].points).toBe(15);
        expect(() => claimEventTier(pack, c, w, 1, at(200))).toThrow("TIER_NOT_REACHED");
        const once = claimEventTier(pack, c, w, 0, at(200)).base;
        expect(() => claimEventTier(pack, once, w, 0, at(200))).toThrow("ALREADY_CLAIMED");
        expect(() => claimEventTier(pack, c, w, 0, at(4200))).toThrow("EVENT_CLOSED");
        const later = { ...w, startsAt: at(500), endsAt: at(900) };
        expect(() => claimEventTier(pack, c, later, 0, at(200))).toThrow("EVENT_NOT_STARTED");
        expect(() => claimEventTier(pack, c, w, 9, at(200))).toThrow("no tier 9");
    });

    it("can claim while ended, during claimSeconds", () => {
        expect(eventState(pack, w, at(3700))).toBe("ended");
        expect(claimEventTier(pack, c, w, 0, at(3700)).base.events[0].claims).toMatchObject([
            { scope: "personal", tier: 0 },
        ]);
    });
});

describe("a window for some worlds", () => {
    const [everyWorld, own, others] = [null, ["one", "world"], ["one", "two"]].map(
        (worldIds, index) => ({
            ...window(`w${index}`, "gather-sprint", at(0), at(3600)),
            worldIds,
        })
    );

    it("takes a base's facts and claims only when its home world is one of them", () => {
        const scored = recordFact(
            pack,
            withWindows(base(), everyWorld, own, others),
            gathered(200)
        );

        expect(scored.events.map(({ points }) => points)).toEqual([25, 25, 0]);
        expect(scored.events[2]).toEqual(emptyProgress(others));
        expect(claimEventTier(pack, scored, own, 0, at(190)).resources).toEqual({ alpha: 50 });
        expect(() => claimEventTier(pack, scored, others, 0, at(190))).toThrow(
            "doesn't run for the base's world"
        );
    });

    it("pays nothing for points an older server saved for a base of another world", () => {
        const saved = withWindows(base(), others);
        const events = saved.events.map((progress) => ({ ...progress, points: 30 }));

        const settled = settle(pack, { ...saved, events }, at(4300));

        expect(settled.events).toMatchObject([{ points: 30, delivered: true, claims: [] }]);
        expect(settled.reports).toEqual([]);
    });

    it("needs worlds that differ, at least one", () => {
        const request = { templateId: "gather-sprint", startsAt: at(60) };
        const schedule = (worldIds?: Array<string> | null) =>
            scheduleWindow(pack, "w", { ...request, worldIds }, at(0)).worldIds;

        expect(schedule()).toBeNull();
        expect(schedule(null)).toBeNull();
        expect(schedule(["two", "one"])).toEqual(["two", "one"]);
        for (const worldIds of [[], ["one", "one"]]) {
            expect(() => schedule(worldIds)).toThrow("worldIds must be distinct");
        }
    });
});

describe("the base's event view", () => {
    it("shows state, tiers, eligibility and unmet requirements", () => {
        const w = window("w", "storehouse-gathering", at(0), at(3600));
        const view = eventStatus(pack, base(), w, at(10));
        expect(view).toMatchObject({
            eventId: "w",
            state: "active",
            points: 0,
            eligible: false,
            unmet: [{ buildingId: "storehouse", level: 1 }],
            tiers: [{ points: 1, reached: false, claimed: false }],
        });
        expect(eventState(pack, w, at(-1))).toBe("upcoming");
        expect(eventState(pack, w, at(3600))).toBe("closed");
    });
});

describe("job completion facts", () => {
    it("lets rules name building, training and research facts", () => {
        for (const [on, per] of [
            ["building.upgraded", "level"],
            ["unit.trained", "count"],
            ["research.completed", "level"],
        ]) {
            expect(withRule({ on, points: { per, points: 1 } })).not.toThrow();
        }
    });

    it("records each when its job finishes, in the window then", () => {
        const sprint = parseContentPack({
            ...files,
            events: [
                {
                    id: "growth",
                    durationSeconds: 60,
                    rules: [
                        { on: "building.upgraded", where: { buildingId: "storehouse" }, points: 1 },
                        { on: "unit.trained", points: { per: "count", points: 2 } },
                        { on: "research.completed", where: { level: { min: 1 } }, points: 10 },
                    ],
                },
            ],
        });
        const c = withWindows(
            {
                ...base(),
                buildQueue: [{ ...job(at(50)), buildingId: "storehouse", slot: 0, targetLevel: 1 }],
                trainingQueue: [{ ...job(at(150)), unitId: "unit-a", count: 3 }],
                researchQueue: [{ ...job(at(250)), researchId: "research-a", targetLevel: 1 }],
            },
            window("early", "growth", at(0), at(100)),
            window("late", "growth", at(100), at(300))
        );
        const settled = settle(sprint, c, at(400));
        expect(settled.events.map((e) => e.points)).toEqual([1, 16]);
    });
});

describe("alliance scope", () => {
    const member = (allianceId: string, joinedAt = at(-10)): Base => ({
        ...base(),
        memberships: [{ baseId: "a", allianceId, joinedAt, leftAt: null }],
    });
    const w = window("w", "gather-sprint", at(0), at(3600));
    const others = (points: number, allianceId = "x") => [{ window: w, allianceId, points }];

    it("validates alliance tiers and scope coefficients at boot", () => {
        expect(() =>
            parseContentPack({
                ...files,
                events: [
                    {
                        id: "x",
                        durationSeconds: 60,
                        scopes: { alliance: -1 },
                        rules: [{ on: "resource.gathered", points: 1 }],
                        allianceTiers: [
                            { points: 5, reward: { resources: { alpha: 1 } } },
                            { points: 5, reward: { resources: { gold: 1 } } },
                        ],
                    },
                ],
            })
        ).toThrow(/scopes[\s\S]*tier points must rise[\s\S]*unknown resource "gold"/);
    });

    it("weights each rule by its scope coefficient, the rule's over the template's", () => {
        const weighted: EventTemplate = {
            ...template([
                { on: "resource.gathered", where: {}, points: 3, scopes: {} },
                { on: "resource.gathered", where: {}, points: 3, scopes: { alliance: 0.5 } },
            ]),
            scopes: { personal: 1, alliance: 2 },
        };
        expect(scoreFact(weighted, gathered(1))).toBe(6);
        // 3 × 2 + floor(3 × 0.5)
        expect(scoreFact(weighted, gathered(1), "alliance")).toBe(7);
    });

    it("gives alliance points to the alliance recorded on the fact, so they stay after a transfer", () => {
        const c = withWindows(base(), w);
        const scored = [fact("x"), fact("y"), fact(null)].reduce(
            (current, next) => recordFact(pack, current, next),
            c
        );
        // Personal 25 each; alliance (20 × 2) + (5 × 0) per fact; the home world all of it.
        expect(scored.events[0]).toMatchObject({ points: 75, alliancePoints: { x: 40, y: 40 } });
        expect(scored.events[0].worldPoints).toEqual({ world: 75 });
    });

    it("lets each member claim its own copy of a tier its alliance reached", () => {
        const c = recordFact(pack, withWindows(member("x"), w), fact("x"));
        expect(() =>
            claimEventTier(pack, withWindows(base(), w), w, 0, at(200), { scope: "alliance" })
        ).toThrow("NOT_IN_ALLIANCE");
        expect(() => claimEventTier(pack, c, w, 1, at(200), { scope: "alliance" })).toThrow(
            "TIER_NOT_REACHED"
        );

        const claimed = claimEventTier(pack, c, w, 1, at(200), {
            scope: "alliance",
            others: others(20),
        });
        expect(claimed.items).toEqual({ "crate-alpha": 1 });
        expect(claimed.base.events[0]).toMatchObject({
            claims: [{ scope: "alliance", tier: 1, allianceId: "x" }],
        });
        expect(() =>
            claimEventTier(pack, claimed.base, w, 1, at(200), {
                scope: "alliance",
                others: others(20),
            })
        ).toThrow("ALREADY_CLAIMED");
        expect(claimEventTier(pack, claimed.base, w, 0, at(200)).base.events[0]).toMatchObject({
            claims: [
                { scope: "alliance", tier: 1 },
                { scope: "personal", tier: 0 },
            ],
        });
    });

    it("shows the current alliance's points and tiers", () => {
        const c = recordFact(pack, withWindows(member("x"), w), fact("x"));
        expect(eventStatus(pack, c, w, at(200), others(5)).alliance).toMatchObject({
            allianceId: "x",
            points: 45,
            tiers: [
                { points: 30, reached: true, claimed: false },
                { points: 60, reached: false, claimed: false },
            ],
        });
        expect(eventStatus(pack, base(), w, at(200)).alliance).toBeNull();
    });

    it("delivers reached alliance tiers to a member with no points of its own", () => {
        const c = member("x");
        const done = settle(pack, c, at(4200), { alliancePoints: others(70) });
        expect(done.events[0]).toMatchObject({
            delivered: true,
            claims: [
                { scope: "alliance", tier: 0 },
                { scope: "alliance", tier: 1 },
            ],
        });
        expect(done.items["crate-alpha"]).toBe((c.items["crate-alpha"] ?? 0) + 1);
        expect(done.reports.at(-1)).toMatchObject({
            id: "event:w",
            payload: { tiers: [], allianceId: "x", alliancePoints: 70, allianceTiers: [0, 1] },
        });

        // Settled past the claim period already: delivered then, not again.
        const later = settle(pack, done, at(9000), { alliancePoints: others(70) });
        expect(later.reports).toEqual(done.reports);
        // Another alliance's points, or none, deliver nothing.
        expect(settle(pack, c, at(4200), { alliancePoints: others(70, "y") }).reports).toEqual(
            c.reports
        );
    });

    it("claims and delivers by the frozen totals once the window is finalised", () => {
        const frozenWindow = { ...w, claimEndsAt: at(4200) };
        const frozen = [{ window: frozenWindow, allianceId: "x", points: 45, final: true }];

        // Saved, the gatherer's 40 and others' 20 would reach tier 1; frozen, 45 reaches tier 0.
        const c = recordFact(pack, withWindows(member("x"), w), fact("x"));
        expect(() =>
            claimEventTier(pack, c, w, 1, at(3700), { scope: "alliance", others: frozen })
        ).toThrow("TIER_NOT_REACHED");
        expect(
            claimEventTier(pack, c, w, 0, at(3700), { scope: "alliance", others: frozen }).resources
        ).toEqual({ alpha: 20 });
        expect(eventStatus(pack, c, w, at(3700), frozen).alliance?.points).toBe(45);

        const done = settle(pack, member("x"), at(4200), { alliancePoints: frozen });
        expect(done.reports.at(-1)).toMatchObject({
            payload: { allianceId: "x", alliancePoints: 45, allianceTiers: [0] },
        });

        // An alliance the ranking left out scored nothing, whatever this base saved since.
        const unranked = withWindows(member("x"), frozenWindow);
        expect(
            eventStatus(pack, recordFact(pack, unranked, fact("x")), frozenWindow, at(3700))
                .alliance
        ).toMatchObject({ points: 0 });
    });

    it("delivers the frozen total of a window finalised while the base is being settled", async () => {
        const c = recordFact(pack, withWindows(member("x"), w), fact("x"));
        const frozenWindow = { ...w, claimEndsAt: at(4200) };
        // Another server finalises the window right after the first of the two reads.
        let reads = 0;
        const isFinal = () => ++reads > 1;
        const sources: SettleSources = {
            rallies: async () => [],
            nodeArrivals: async () => [],
            memberships: async () => [],
            eventSchedules: async () => [],
            savedWindows: async () => (isFinal() ? [frozenWindow] : []),
            alliancePoints: async () =>
                isFinal()
                    ? [{ window: frozenWindow, allianceId: "x", points: 60, final: true }]
                    : others(20),
        };

        const done = await settleWith(pack, sources, c, at(4200));
        expect(done.reports.at(-1)).toMatchObject({
            payload: { allianceId: "x", alliancePoints: 60, allianceTiers: [0, 1] },
        });
    });

    it("keeps a finalised window's claim period when a new pack changes it", () => {
        const points = [{ ...others(70)[0], final: true }];
        const longer = {
            ...pack,
            events: pack.events.map((event) => ({ ...event, claimSeconds: 9000 })),
        };
        const frozenWindow = { ...w, claimEndsAt: at(4200) };
        const frozen = points.map((entry) => ({ ...entry, window: frozenWindow }));

        // Delivered under the old pack, then settled under the new one while its claims would run.
        const done = settle(pack, member("x"), at(4200), { alliancePoints: frozen });
        const later = settle(longer, { ...done, events: [] }, at(14_000), {
            alliancePoints: frozen,
        });
        expect(later.reports).toEqual(done.reports);
        expect(() => claimEventTier(longer, done, frozenWindow, 0, at(5000))).toThrow(
            "EVENT_CLOSED"
        );
    });
});

describe("rankings", () => {
    const race = pack.events.find((e) => e.id === "gather-race")!;
    const w = window("w", "gather-race", at(0), at(3600));

    it("rejects rank ranges that end before they start or overlap", () => {
        const reward = { resources: { alpha: 1 } };

        expect(ranked([{ from: 3, to: 2, reward }])).toThrow("must not end before it starts");
        expect(
            ranked([
                { from: 1, to: 3, reward },
                { from: 3, to: 5, reward },
            ])
        ).toThrow("rise without overlapping");
        expect(ranked([{ from: 1, to: 1, reward: { resources: { gold: 1 } } }])).toThrow(
            'unknown resource "gold"'
        );
    });

    it("defaults settleSeconds to 0 and freezes that long after the end, and the delay", () => {
        expect(pack.events.find((e) => e.id === "gather-sprint")?.settleSeconds).toBe(0);
        expect(finalizesAt(race, w)).toEqual(at(3660));
        expect(freezesAt(pack, w, 5000)).toEqual(at(3665));
        expect(isFreezeDue(pack, w, at(3664), 5000)).toBe(false);
        expect(isFreezeDue(pack, w, at(3665), 5000)).toBe(true);
        // Without its template, a window waits for it, however long.
        const gone = { ...w, templateId: "gone" };
        expect(freezesAt(pack, gone, 0)).toBeNull();
        expect(isFreezeDue(pack, gone, at(100 * 86_400), 0)).toBe(false);
    });

    it("keeps the claim period a window has", () => {
        expect(frozenClaimEndsAt(race, w)).toEqual(at(3600));
        expect(frozenClaimEndsAt(race, { ...w, claimEndsAt: at(3700) })).toEqual(at(3700));
    });

    it("ends the history that long after the window is due to freeze", () => {
        expect(historyEndsAt(pack, w, 10_000)).toEqual(at(3670));
        // Without its template, the window has no settle time.
        expect(historyEndsAt(pack, { ...w, templateId: "gone" }, 10_000)).toEqual(at(3610));
    });

    it("finds the reward for a rank among the ranges", () => {
        const ranges = race.rankRewards.personal;
        expect(rankRewardOf(ranges, 1)).toEqual(ranges[0].reward);
        expect(rankRewardOf(ranges, 3)).toEqual(ranges[1].reward);
        expect(rankRewardOf(ranges, 4)).toBeNull();
        expect(lastRewardedRank(ranges)).toBe(3);
        expect(lastRewardedRank([])).toBe(0);
    });

    it("makes one prize per winner, with its personal and alliance rewards together", () => {
        let ids = 0;
        const newId = () => `prize-${++ids}`;
        const places = {
            personal: [
                { id: "a", points: 30, rank: 2 },
                { id: "b", points: 1, rank: 4 },
            ],
            alliance: [{ id: "x", points: 90, rank: 1 }],
            members: [
                { baseId: "a", allianceId: "x" },
                { baseId: "c", allianceId: "x" },
            ],
        };

        const prizes = rankPrizes(pack, w, places, at(3660), newId);

        const won = { kind: "event.ranked", sourceId: "w", createdAt: at(3660), expiresAt: null };
        expect(prizes).toEqual([
            {
                ...won,
                id: "prize-1",
                baseId: "a",
                details: {
                    eventId: "w",
                    templateId: "gather-race",
                    rank: 2,
                    points: 30,
                    allianceId: "x",
                    allianceRank: 1,
                    alliancePoints: 90,
                },
                reward: { resources: {}, items: { "speedup-1m": 1, "crate-alpha": 1 } },
                claimedAt: null,
            },
            {
                ...won,
                id: "prize-2",
                baseId: "c",
                details: {
                    eventId: "w",
                    templateId: "gather-race",
                    rank: null,
                    points: 0,
                    allianceId: "x",
                    allianceRank: 1,
                    alliancePoints: 90,
                },
                reward: { resources: {}, items: { "crate-alpha": 1 } },
                claimedAt: null,
            },
        ]);
        expect(rankPrizes(pack, { ...w, templateId: "gone" }, places, at(3660), newId)).toEqual([]);
    });

    it("lets a pack's prizes expire some days after the freeze", () => {
        const expiring = parseContentPack({
            ...files,
            events: [{ ...race, prizeExpiresDays: 2 }],
        });
        const places = { personal: [{ id: "a", points: 3, rank: 1 }], alliance: [], members: [] };

        const [prize] = rankPrizes(expiring, w, places, at(3660), () => "prize");

        expect(prize).toMatchObject({ reward: { resources: { alpha: 100 } } });
        expect(prize.expiresAt).toEqual(new Date(at(3660).getTime() + 2 * 86_400_000));
        for (const days of [0, 1.5]) {
            expect(() =>
                parseContentPack({ ...files, events: [{ ...race, prizeExpiresDays: days }] })
            ).toThrow("prizeExpiresDays");
        }
    });
});

describe("combat facts", () => {
    const hunt = parseContentPack({
        ...files,
        events: [
            {
                id: "hunt",
                durationSeconds: 60,
                rules: [
                    { on: "spawn.defeated", points: { per: "level", points: 10 } },
                    { on: "attack.won", points: 7 },
                ],
            },
        ],
    });
    // 6 tiles from spawn-1 at (10, 10): arrives at 60, home at 120.
    const hunter = (units: Record<string, number>, spawnId: string) =>
        startMarch(
            hunt,
            { ...base(units), position: { x: 10, y: 4 } },
            { id: "m1", spawnId },
            units,
            t0
        );

    it("records spawn.defeated with the level when a march wins, at its arrival", () => {
        const won = withWindows(
            hunter({ "unit-a": 5 }, "spawn-1"),
            window("before", "hunt", at(0), at(60)),
            window("during", "hunt", at(60), at(100))
        );
        expect(settle(hunt, won, at(200)).events.map((e) => e.points)).toEqual([0, 10]);

        const lost = withWindows(
            hunter({ "unit-a": 1 }, "spawn-3"),
            window("all", "hunt", at(0), at(1000))
        );
        expect(settle(hunt, lost, at(1000)).events[0].points).toBe(0);
    });

    it("records attack.won when the attacker wins, at the landing, from the result it is given", () => {
        const defender = {
            ...foundBase(hunt, { id: "b", accountId: "b", homeWorldId: "world" }, t0),
            position: { x: 6, y: 10 },
        };
        const sent = withWindows(
            startAttack(
                hunt,
                base({ "unit-a": 5 }),
                { id: "m1", target: defender },
                { "unit-a": 5 },
                t0
            ),
            window("all", "hunt", at(0), at(1000))
        );
        const settled = (winner: "attacker" | "defender") => {
            const result = {
                outcome: "fought" as const,
                winner,
                rounds: 1,
                attackerLosses: {},
                defenderLosses: {},
                loot: {},
            };
            const arrived = settle(hunt, sent, sent.marches[0].arrivesAt);
            const landed = attackLandedAt(hunt, arrived, "m1", {
                target: defender,
                result,
                attackerBaseIds: [sent.id],
            });
            return settle(hunt, landed, at(1000)).events[0].points;
        };
        expect(settled("attacker")).toBe(7);
        expect(settled("defender")).toBe(0);
    });
});
