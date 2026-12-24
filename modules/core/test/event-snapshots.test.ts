import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    claimEndsAt,
    claimEventTier,
    definitionOf,
    emptyProgress,
    eventStatus,
    foundBase,
    parseContentPack,
    rankPrizes,
    recordFact,
    settle,
    templateOf,
    type Base,
    type EventDefinition,
    type EventWindow,
    type Fact,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string) => JSON.parse(readFileSync(new URL(file, dir), "utf8"));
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
const sprint = pack.events.find((template) => template.id === "gather-sprint")!;
const race = pack.events.find((template) => template.id === "gather-race")!;

const t0 = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);

/**
 * What gather-sprint was when its windows took their snapshots: 1 point per gathering, whatever
 * it brought, and one tier at 1 point paying 7 alpha. The pack has changed it since.
 */
const before: EventDefinition = {
    ...definitionOf(sprint),
    scopes: {},
    rules: [{ on: "resource.gathered", where: {}, points: 1, scopes: {} }],
    tiers: [{ points: 1, reward: { resources: { alpha: 7 }, items: {} } }],
    allianceTiers: [],
};

const window = (id: string, snapshot?: EventDefinition): EventWindow => ({
    id,
    templateId: "gather-sprint",
    startsAt: at(0),
    endsAt: at(3600),
    createdAt: t0,
    worldIds: null,
    ...(snapshot && { snapshot: { definition: snapshot, saved: true } }),
});
const base = (...windows: Array<EventWindow>): Base => ({
    ...foundBase(pack, { id: "a", accountId: "a", homeWorldId: "world" }, t0),
    position: { x: 6, y: 4 },
    events: windows.map(emptyProgress),
});
/** 200 beta gathered at 100 by a base of `world` in no alliance. */
const gathered: Fact = {
    kind: "resource.gathered",
    occurredAt: at(100),
    allianceId: null,
    worldId: "world",
    attributes: { resourceId: "beta", amount: 200, nodeLevel: 1 },
};

describe("a window's snapshot", () => {
    it("scores by the snapshot, and a window without one by the pack, which it then carries", () => {
        const scored = recordFact(pack, base(window("frozen", before), window("new")), gathered);

        const [frozen, fresh] = scored.events;
        expect(frozen.points).toBe(1);
        expect(frozen.window.snapshot).toEqual({ definition: before, saved: true });
        // 200 beta at 1 per 10, and 5 for the node: the pack's rules.
        expect(fresh.points).toBe(25);
        expect(fresh.window.snapshot).toEqual({ definition: definitionOf(sprint), saved: false });
    });

    it("claims, shows and delivers the snapshot's tiers", () => {
        const scored = recordFact(pack, base(window("w", before)), gathered);
        const w = scored.events[0].window;

        const view = eventStatus(pack, scored, w, at(200));
        expect(view.tiers).toEqual([
            { points: 1, reward: before.tiers[0].reward, reached: true, claimed: false },
        ]);
        expect(() => claimEventTier(pack, scored, w, 1, at(200))).toThrow("no tier 1");
        const claimed = claimEventTier(pack, scored, w, 0, at(200));
        expect(claimed.resources).toEqual({ alpha: 7 });

        const unclaimed = settle(pack, scored, at(4200));
        expect(unclaimed.events[0].claims).toMatchObject([
            { scope: "personal", tier: 0, credit: { resources: { alpha: 7 }, target: 1 } },
        ]);
    });

    it("marks the pack's definition on a window paid without one, to be saved with the claim", () => {
        const scored = recordFact(pack, base(window("w")), gathered);
        const unsaved = {
            ...scored,
            events: scored.events.map((progress) => ({ ...progress, window: window("w") })),
        };

        const claimed = claimEventTier(pack, unsaved, window("w"), 0, at(200));

        expect(claimed.base.events[0].window.snapshot).toEqual({
            definition: definitionOf(sprint),
            saved: false,
        });
    });

    it("marks the pack's definition on a delivery that pays, and not on one with nothing", () => {
        const passed = settle(pack, base(window("empty")), at(4200));
        expect(passed.events[0]).toMatchObject({ delivered: true });
        expect(passed.events[0].window.snapshot).toBeUndefined();

        const scored = recordFact(pack, base(window("w")), gathered);
        const unsaved = {
            ...scored,
            events: scored.events.map((progress) => ({ ...progress, window: window("w") })),
        };
        const paid = settle(pack, unsaved, at(4200));
        expect(paid.events[0].window.snapshot).toEqual({
            definition: definitionOf(sprint),
            saved: false,
        });
    });

    it("keeps the pack's times, and needs the template in the pack", () => {
        const longer = parseContentPack({
            ...files,
            events: files.events.map((template: { id: string }) =>
                template.id === "gather-sprint" ? { ...template, claimSeconds: 900 } : template
            ),
        });
        const w = window("w", before);

        expect(claimEndsAt(templateOf(longer, w)!, w)).toEqual(at(4500));
        expect(templateOf(pack, { ...w, templateId: "gone" })).toBeUndefined();
    });

    it("pays rank prizes by the snapshot's rewards and expiry, also when it has none", () => {
        const expiring = parseContentPack({
            ...files,
            events: files.events.map((template: { id: string }) =>
                template.id === "gather-race" ? { ...template, prizeExpiresDays: 2 } : template
            ),
        });
        const reward = { resources: { alpha: 3 }, items: {} };
        const snapshot = {
            ...definitionOf(race),
            rankRewards: { personal: [{ from: 1, to: 1, reward }], alliance: [] },
        };
        const w = { ...window("w", snapshot), templateId: "gather-race" };
        const places = { personal: [{ id: "a", points: 3, rank: 1 }], alliance: [], members: [] };

        const [prize] = rankPrizes(expiring, w, places, at(3660), () => "prize");

        expect(prize).toMatchObject({ reward, expiresAt: null });
    });
});
