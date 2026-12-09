import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    allianceAt,
    approveRequest,
    createAlliance,
    joinAlliance,
    kickMember,
    leaveAlliance,
    parseContentPack,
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
});
