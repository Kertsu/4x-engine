import { describe, expect, it } from "vitest";

import {
    claimAllianceRewards,
    listAllianceRewards,
    parseContentPack,
    type AllianceRoleStint,
} from "../src/index.js";

const files = {
    resources: [{ id: "resource", defaultStorage: 100 }],
    buildings: [],
    items: [{ id: "item", effect: { type: "resources", amounts: { resource: 1 } } }],
};
const rankReward = { intervalSeconds: 10, resources: { resource: 3 } };
const titleReward = { intervalSeconds: 6, items: { item: 2 } };
const settings = {
    allianceRewardExpirySeconds: 25,
    allianceRanks: [{ id: "seat", reward: rankReward }],
    allianceTitles: [{ id: "seat", seats: 1, reward: titleReward }],
};
const pack = parseContentPack({ ...files, colony: settings });
const at = (seconds: number) => new Date(seconds * 1000);

function stint(
    id: string,
    kind: AllianceRoleStint["kind"],
    started: number,
    ended?: number
): AllianceRoleStint {
    return {
        id,
        kind,
        roleId: "seat",
        startedAt: at(started),
        endedAt: ended === undefined ? null : at(ended),
        claims: { through: 0, individual: [] },
    };
}

describe("alliance reward pack validation", () => {
    it("accepts separate rank and title rewards and defaults the other amounts to empty", () => {
        expect(pack.colony.allianceRanks[0]?.reward).toEqual({ ...rankReward, items: {} });
        expect(pack.colony.allianceTitles[0]?.reward).toEqual({ ...titleReward, resources: {} });
        expect(parseContentPack(files).colony.allianceRewardExpirySeconds).toBeUndefined();
    });

    it.each([
        ["missing", undefined],
        ["zero", 0],
        ["fractional", 0.5],
    ])("rejects a %s expiry", (_label, expiry) => {
        expect(() =>
            parseContentPack({
                ...files,
                colony: { ...settings, allianceRewardExpirySeconds: expiry },
            })
        ).toThrow(/allianceRewardExpirySeconds/);
    });

    it.each([
        [{ ...rankReward, intervalSeconds: 0 }, /intervalSeconds/],
        [{ ...rankReward, intervalSeconds: 1.5 }, /intervalSeconds/],
        [{ intervalSeconds: 10 }, /must grant resources or items/],
        [{ ...rankReward, resources: { resource: -1 } }, /resources.resource/],
        [{ ...rankReward, resources: { absent: 1 } }, /unknown resource "absent"/],
        [{ ...rankReward, items: { item: 1.5 } }, /items.item/],
        [{ ...rankReward, items: { absent: 1 } }, /unknown item "absent"/],
    ])("rejects invalid rewards: %j", (reward, message) => {
        expect(() =>
            parseContentPack({
                ...files,
                colony: { ...settings, allianceRanks: [{ id: "seat", reward }] },
            })
        ).toThrow(message);
    });

    it("also checks title reward references", () => {
        expect(() =>
            parseContentPack({
                ...files,
                colony: {
                    ...settings,
                    allianceTitles: [
                        { id: "seat", seats: 1, reward: { ...titleReward, items: { absent: 1 } } },
                    ],
                },
            })
        ).toThrow(/unknown item "absent"/);
    });
});

describe("alliance interval rewards", () => {
    it("requires whole intervals within each uninterrupted stint and includes an exact end", () => {
        const history = [stint("first", "rank", 0, 9), stint("second", "rank", 10, 20)];
        expect(listAllianceRewards(pack, history, at(45 - 0.001), { limit: 10 })).toEqual([
            {
                stintId: "second",
                interval: 1,
                kind: "rank",
                roleId: "seat",
                earnedAt: at(20),
                expiresAt: at(45),
                resources: { resource: 3 },
                items: {},
            },
        ]);
        expect(listAllianceRewards(pack, history, at(45), { limit: 10 })).toEqual([]);
        expect(
            listAllianceRewards(pack, [stint("open", "rank", 0)], at(9.999), { limit: 10 })
        ).toEqual([]);
    });

    it("expires each old interval without resetting an ongoing stint", () => {
        const history = [stint("open", "rank", 0)];
        const now = at(35);
        const payouts = listAllianceRewards(pack, history, now, { limit: 10 });
        expect(payouts.map(({ interval }) => interval)).toEqual([2, 3]);
        expect(() =>
            claimAllianceRewards(pack, history, now, { stintId: "open", interval: 1 })
        ).toThrow(expect.objectContaining({ code: "UNKNOWN_ALLIANCE_REWARD" }));
    });

    it("claims out of order, then credits only the rest across both seats", () => {
        const rank = stint("rank", "rank", 0);
        const title = stint("title", "title", 10, 22);
        const now = at(24);
        const one = claimAllianceRewards(pack, [rank, title], now, {
            stintId: rank.id,
            interval: 2,
        });
        expect(one).toEqual({
            resources: { resource: 3 },
            items: {},
            changes: [{ stintId: rank.id, claims: { through: 0, individual: [2] } }],
        });
        const after = [{ ...rank, claims: one.changes[0].claims }, title];
        expect(
            listAllianceRewards(pack, after, now, { limit: 10 }).map(({ interval }) => interval)
        ).toEqual([1, 1, 2]);
        expect(() =>
            claimAllianceRewards(pack, after, now, { stintId: rank.id, interval: 2 })
        ).toThrow(expect.objectContaining({ code: "UNKNOWN_ALLIANCE_REWARD" }));
        expect(claimAllianceRewards(pack, after, now, { all: true })).toEqual({
            resources: { resource: 3 },
            items: { item: 4 },
            changes: [
                { stintId: rank.id, claims: { through: 2, individual: [] } },
                { stintId: title.id, claims: { through: 2, individual: [] } },
            ],
        });
    });

    it("breaks equal-time page ties by stint id", () => {
        const history = [stint("title", "title", 4), stint("rank", "rank", 0)];
        const now = at(15);
        const first = listAllianceRewards(pack, history, now, { limit: 1 });
        expect(first.map(({ stintId }) => stintId)).toEqual(["rank"]);
        expect(
            listAllianceRewards(pack, history, now, { limit: 1, after: first[0] }).map(
                ({ stintId }) => stintId
            )
        ).toEqual(["title"]);
    });
});
