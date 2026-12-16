import { describe, expect, it } from "vitest";

import {
    addSeconds,
    foundColony,
    grantsAt,
    isScoutOut,
    parseContentPack,
    recallScout,
    startScout,
} from "../src/index.js";

const files = {
    resources: [{ id: "wood", starting: 100, defaultStorage: 100 }],
    buildings: [],
    items: [
        { id: "ward", effect: { type: "perk", seconds: 3600, grants: { shield: 1 } } },
        { id: "permit", effect: { type: "perk", seconds: 3600, grants: { scouts: 1 } } },
    ],
    roles: [
        {
            id: "ranger",
            grants: { shield: 1 },
            effects: [
                { type: "scoutSpeed", percent: 20 },
                { type: "scoutSpeed", percent: 20 },
            ],
        },
        { id: "slow", effects: [{ type: "scoutSpeed", percent: -100 }] },
    ],
};
const pack = parseContentPack({
    ...files,
    colony: { scoutSpeed: 5, scoutCost: { wood: 12 }, grants: { scouts: 1, marches: 0 } },
});
const now = new Date(0);
const sender = {
    ...foundColony(pack, { id: "sender", accountId: "sender" }, now),
    position: { x: 0, y: 0 },
};
const target = {
    ...foundColony(pack, { id: "target", accountId: "target" }, now),
    position: { x: 3, y: 4 },
};
const order = { id: "scout", target, allied: false, scouts: [] };
const ward = { itemId: "ward", startedAt: now, endsAt: addSeconds(now, 3600) };
const permit = { ...ward, itemId: "permit" };

describe("dispatch", () => {
    it("pays in full, ends only shield perks, and rounds both legs at the boosted speed", () => {
        const ranger = { ...sender, role: "ranger", perks: [ward, permit] };
        const { colony, scout } = startScout(pack, ranger, order, now);

        expect(colony.resources).toEqual({ wood: 88 });
        expect(colony.units).toEqual(sender.units);
        expect(colony.perks).toEqual([permit]);
        expect(grantsAt(pack, colony, now)).toMatchObject({ shield: 1, marches: 0 });
        expect(ranger.resources).toEqual({ wood: 100 });
        expect(scout).toMatchObject({
            id: "scout",
            senderColonyId: sender.id,
            targetColonyId: target.id,
            startedAt: now,
            arrivesAt: addSeconds(now, 2572),
            returnsAt: addSeconds(now, 5144),
        });
    });

    it("takes at least a second per leg and uses the same speed floor as transfers", () => {
        const sameTile = { ...target, position: sender.position };
        expect(startScout(pack, sender, { ...order, target: sameTile }, now).scout).toMatchObject({
            arrivesAt: addSeconds(now, 1),
            returnsAt: addSeconds(now, 2),
        });
        const slow = startScout(pack, { ...sender, role: "slow" }, order, now).scout;
        expect(slow.arrivesAt).toEqual(addSeconds(now, 360_000));
    });

    it("holds an outgoing slot through arrival and frees it exactly at return", () => {
        const { scout } = startScout(pack, sender, order, now);
        const next = { ...order, id: "next", scouts: [scout] };

        expect(() => startScout(pack, sender, next, scout.arrivesAt)).toThrow(
            expect.objectContaining({ code: "SCOUT_LIMIT_REACHED", kind: "conflict" })
        );
        expect(startScout(pack, sender, next, scout.returnsAt).scout.id).toBe("next");
        expect(
            startScout(pack, sender, { ...next, senderExtraGrants: [{ scouts: 1 }] }, now).scout.id
        ).toBe("next");
        expect(
            startScout(
                pack,
                sender,
                { ...next, scouts: [{ ...scout, senderColonyId: target.id }] },
                now
            ).scout.id
        ).toBe("next");
    });

    it("defaults to off and supports a runtime grant with a configured speed", () => {
        const off = parseContentPack({ ...files, items: [] });
        expect(() => startScout(off, sender, order, now)).toThrow(
            expect.objectContaining({ code: "SCOUTING_NOT_ALLOWED", kind: "forbidden" })
        );
        const extra = { ...order, senderExtraGrants: [{ scouts: 1 }] };
        expect(() => startScout(off, sender, extra, now)).toThrow(
            expect.objectContaining({ code: "INVALID_CONTENT_PACK" })
        );
        const free = parseContentPack({ ...files, colony: { scoutSpeed: 5 } });
        expect(startScout(free, sender, extra, now).colony.resources).toEqual(sender.resources);
    });

    it.each([
        [{ target: null }, "UNKNOWN_COLONY", "invalid"],
        [{ target: sender }, "UNKNOWN_COLONY", "invalid"],
        [{ allied: true }, "ALLIED_TARGET", "conflict"],
        [{ target: { ...target, perks: [ward] } }, "TARGET_SHIELDED", "conflict"],
    ] as const)("rejects an invalid target (%s)", (overrides, code, kind) => {
        expect(() => startScout(pack, sender, { ...order, ...overrides }, now)).toThrow(
            expect.objectContaining({ code, kind })
        );
    });

    it("rejects dispatch without enough resources", () => {
        expect(() => startScout(pack, { ...sender, resources: { wood: 11 } }, order, now)).toThrow(
            expect.objectContaining({ code: "INSUFFICIENT_RESOURCES", kind: "conflict" })
        );
    });
});

describe("recall", () => {
    it("walks back for exactly the time travelled, holding the slot and leaving the cost paid", () => {
        const { colony, scout } = startScout(pack, sender, order, now);
        const turn = new Date(1500);
        const recalled = recallScout(scout, turn);
        const next = { ...order, id: "next", scouts: [recalled] };

        expect(recalled).toMatchObject({
            recalledAt: turn,
            arrivesAt: scout.arrivesAt,
            returnsAt: addSeconds(now, 3),
        });
        expect(isScoutOut(recalled, new Date(2999))).toBe(true);
        expect(isScoutOut(recalled, recalled.returnsAt)).toBe(false);
        expect(() => startScout(pack, colony, next, turn)).toThrow(
            expect.objectContaining({ code: "SCOUT_LIMIT_REACHED" })
        );
        expect(startScout(pack, colony, next, recalled.returnsAt).colony.resources).toEqual({
            wood: 76,
        });
    });

    it("cannot be recalled before dispatch, again, or at or after arrival", () => {
        const { scout } = startScout(pack, sender, order, now);
        const recalled = recallScout(scout, now);
        for (const [candidate, at] of [
            [scout, new Date(-1)],
            [recalled, now],
            [scout, scout.arrivesAt],
            [scout, scout.returnsAt],
        ] as const) {
            expect(() => recallScout(candidate, at)).toThrow(
                expect.objectContaining({ code: "SCOUT_NOT_RECALLABLE", kind: "conflict" })
            );
        }
    });
});
