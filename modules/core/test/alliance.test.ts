import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    allianceAt,
    approveRequest,
    cooldownEndsAt,
    createAlliance,
    joinAlliance,
    kickMember,
    leaveAlliance,
    membershipPruneBefore,
    parseContentPack,
    requireCooldownOver,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
};
const pack = parseContentPack(files);
const capped = parseContentPack({ ...files, colony: { allianceSize: 2 } });
const cooling = parseContentPack({ ...files, colony: { allianceCooldownSeconds: 60 } });
const t0 = new Date("2026-01-01T00:00:00Z");
const at = (sec: number) => new Date(t0.getTime() + sec * 1000);

describe("alliances", () => {
    const founded = createAlliance({ id: "x", name: "X" }, "a", t0);

    it("starts with its founder as leader", () => {
        expect(founded.leaderColonyId).toBe("a");
        expect(founded.members.map((m) => m.colonyId)).toEqual(["a"]);
    });

    it("joins up to the pack's cap", () => {
        const two = joinAlliance(capped, founded, "b", t0);
        expect(two.members.map((m) => m.colonyId)).toEqual(["a", "b"]);
        expect(() => joinAlliance(capped, two, "c", t0)).toThrow(
            expect.objectContaining({ code: "ALLIANCE_FULL" })
        );
        expect(joinAlliance(pack, two, "c", t0).members).toHaveLength(3);
        expect(() => joinAlliance(pack, two, "b", t0)).toThrow(
            expect.objectContaining({ code: "ALREADY_IN_ALLIANCE" })
        );
    });

    it("hands the lead to the longest-standing member, and disbands when empty", () => {
        const three = joinAlliance(pack, joinAlliance(pack, founded, "b", t0), "c", t0);
        const left = leaveAlliance(three, "a")!;
        expect(left.leaderColonyId).toBe("b");
        expect(leaveAlliance(leaveAlliance(left, "b")!, "c")).toBeNull();
        expect(() => leaveAlliance(left, "a")).toThrow(
            expect.objectContaining({ code: "NOT_IN_ALLIANCE" })
        );
    });

    it("lets only the leader kick another member", () => {
        const two = joinAlliance(pack, founded, "b", t0);
        expect(kickMember(two, "a", "b").members.map((m) => m.colonyId)).toEqual(["a"]);
        expect(() => kickMember(two, "b", "a")).toThrow(
            expect.objectContaining({ code: "NOT_LEADER" })
        );
        expect(() => kickMember(two, "a", "a")).toThrow(
            expect.objectContaining({ code: "UNKNOWN_MEMBER" })
        );
        expect(() => kickMember(two, "a", "z")).toThrow(
            expect.objectContaining({ code: "UNKNOWN_MEMBER" })
        );
    });

    it("admits a colony only when the leader approves its request to this alliance", () => {
        const request = { colonyId: "b", allianceId: "x", requestedAt: t0 };
        const two = approveRequest(capped, founded, "a", request, at(5));
        expect(two.members).toEqual([
            { colonyId: "a", joinedAt: t0 },
            { colonyId: "b", joinedAt: at(5) },
        ]);
        expect(() => approveRequest(pack, two, "b", { ...request, colonyId: "c" }, t0)).toThrow(
            expect.objectContaining({ code: "NOT_LEADER" })
        );
        expect(() => approveRequest(pack, founded, "a", null, t0)).toThrow(
            expect.objectContaining({ code: "UNKNOWN_REQUEST" })
        );
        expect(() =>
            approveRequest(pack, founded, "a", { ...request, allianceId: "y" }, t0)
        ).toThrow(expect.objectContaining({ code: "UNKNOWN_REQUEST" }));
        expect(() => approveRequest(capped, two, "a", { ...request, colonyId: "c" }, t0)).toThrow(
            expect.objectContaining({ code: "ALLIANCE_FULL" })
        );
    });

    it("answers who was in which alliance at a moment, from the history", () => {
        const history = [
            { colonyId: "a", allianceId: "x", joinedAt: at(0), leftAt: at(100) },
            { colonyId: "a", allianceId: "y", joinedAt: at(150), leftAt: null },
        ];
        // A stint covers (joinedAt, leftAt]: a change at a moment applies just after it.
        expect(allianceAt(history, "a", at(0))).toBeNull();
        expect(allianceAt(history, "a", at(1))).toBe("x");
        expect(allianceAt(history, "a", at(100))).toBe("x");
        expect(allianceAt(history, "a", at(101))).toBeNull();
        expect(allianceAt(history, "a", at(150))).toBeNull();
        expect(allianceAt(history, "a", at(151))).toBe("y");
        expect(allianceAt(history, "b", at(50))).toBeNull();
    });

    describe("cooldown", () => {
        const history = [
            { colonyId: "a", allianceId: "x", joinedAt: at(0), leftAt: at(100) },
            { colonyId: "a", allianceId: "y", joinedAt: at(110), leftAt: at(200) },
            { colonyId: "b", allianceId: "x", joinedAt: at(0), leftAt: at(500) },
            { colonyId: "c", allianceId: "x", joinedAt: at(0), leftAt: null },
        ];
        const check =
            (colonyId: string, now: Date, p = cooling) =>
            () =>
                requireCooldownOver(p, history, colonyId, now);

        it("runs from the latest stint's end, whatever ended it", () => {
            expect(cooldownEndsAt(cooling, history, "a")).toEqual(at(260));
            expect(check("a", at(259))).toThrow(
                expect.objectContaining({ code: "ALLIANCE_COOLDOWN" })
            );
            // Free from the very moment it ends.
            expect(check("a", at(260))).not.toThrow();
        });

        it("doesn't hold a colony that never left, or any colony without the setting", () => {
            expect(cooldownEndsAt(cooling, history, "c")).toBeNull();
            expect(cooldownEndsAt(cooling, history, "z")).toBeNull();
            expect(cooldownEndsAt(pack, history, "b")).toBeNull();
            expect(check("b", at(500), pack)).not.toThrow();
        });
    });

    describe("pruning stints", () => {
        const limits = {
            horizon: at(1000),
            earliestNodeArrival: null,
            earliestPendingAttack: null,
        };

        it("keeps every stint that ended within the cooldown", () => {
            // Cooldown 60 s at 1030: a stint that ended at 970 still holds its colony until 1030.
            expect(membershipPruneBefore(cooling, at(1030), limits)).toEqual(at(970));
            // Once the cooldown is older than the horizon, the horizon cuts.
            expect(membershipPruneBefore(cooling, at(1200), limits)).toEqual(at(1000));
        });

        it("cuts at the earliest replay still asking, or the horizon", () => {
            expect(membershipPruneBefore(pack, at(2000), limits)).toEqual(at(1000));
            expect(
                membershipPruneBefore(pack, at(2000), {
                    ...limits,
                    earliestNodeArrival: at(800),
                    earliestPendingAttack: at(900),
                })
            ).toEqual(at(800));
        });
    });
});

const withColony = (colony: object) => () => parseContentPack({ ...files, colony });

describe("alliance ranks in the pack", () => {
    const invalid = expect.objectContaining({ code: "INVALID_CONTENT_PACK" });

    it("defaults to no ranks or titles", () => {
        expect(pack.colony.allianceRanks).toEqual([]);
        expect(pack.colony.allianceTitles).toEqual([]);
    });

    it("accepts ranks lowest first, with caps, permissions and titles", () => {
        const parsed = withColony({
            allianceRanks: [{ id: "low" }, { id: "high", cap: 2, permissions: ["kick"] }],
            allianceTitles: [{ id: "seat", seats: 1, minRank: "high" }],
        })();
        expect(parsed.colony.allianceRanks).toEqual([
            { id: "low", permissions: [] },
            { id: "high", cap: 2, permissions: ["kick"] },
        ]);
    });

    it("rejects duplicate ids, bad caps, unknown permissions and unknown minRank", () => {
        expect(withColony({ allianceRanks: [{ id: "a" }, { id: "a" }] })).toThrow(invalid);
        expect(withColony({ allianceRanks: [{ id: "a", cap: 0 }] })).toThrow(invalid);
        expect(withColony({ allianceRanks: [{ id: "a", cap: 1.5 }] })).toThrow(invalid);
        expect(withColony({ allianceRanks: [{ id: "a", permissions: ["fly"] }] })).toThrow(invalid);
        expect(withColony({ allianceRanks: [{ id: "a", permissions: ["kick", "kick"] }] })).toThrow(
            invalid
        );
        expect(
            withColony({
                allianceTitles: [
                    { id: "t", seats: 1 },
                    { id: "t", seats: 1 },
                ],
            })
        ).toThrow(invalid);
        expect(withColony({ allianceTitles: [{ id: "t", seats: 0 }] })).toThrow(invalid);
        expect(
            withColony({
                allianceRanks: [{ id: "a" }],
                allianceTitles: [{ id: "t", seats: 1, minRank: "b" }],
            })
        ).toThrow(invalid);
    });
});
