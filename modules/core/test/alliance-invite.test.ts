import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    createAlliance,
    createInvite,
    invitedReport,
    isPending,
    joinAlliance,
    parseContentPack,
    requireInviteRoom,
    requirePending,
    setMemberRank,
} from "../src/index.js";

const directory = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string) => JSON.parse(readFileSync(new URL(file, directory), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
};
const packWith = (base: object) => parseContentPack({ ...files, base });
const pack = packWith({
    allianceInviteSeconds: 60,
    allianceInviteLimit: 2,
    allianceRanks: [
        { id: "low", permissions: ["invite"] },
        { id: "middle", cap: 1 },
        { id: "high", permissions: ["invite"] },
        { id: "top" },
    ],
});

const start = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);
const code = (value: string) => expect.objectContaining({ code: value });

const founded = createAlliance(pack, { id: "x", name: "X", worldId: "world" }, "leader", start);
/** Its leader, and a member at each of the ranks that members named after them have. */
const alliance = ["low", "middle", "high", "top"].reduce((joined, rankId) => {
    const next = joinAlliance(pack, joined, rankId, start);
    return setMemberRank(pack, next, "leader", rankId, rankId);
}, founded);

const invite = (byBaseId: string, rankId?: string) =>
    createInvite(pack, alliance, { byBaseId, baseId: "invited", rankId }, start);

/** The rank a base gets that joins at `rankId`. */
const landingAt = (rankId: string | null) =>
    joinAlliance(pack, founded, "invited", start, rankId).members[1].rankId;

describe("an alliance invite", () => {
    it("is for the lowest rank unless it names one, and ends after the pack's seconds", () => {
        expect(invite("leader")).toEqual({
            allianceId: "x",
            baseId: "invited",
            byBaseId: "leader",
            rankId: "low",
            invitedAt: start,
            expiresAt: at(60),
        });
        expect(invite("leader", "top").rankId).toBe("top");
    });

    it("waits 7 days, 50 at a time, unless the pack says otherwise", () => {
        const { allianceInviteSeconds, allianceInviteLimit } = parseContentPack(files).base;

        expect(allianceInviteSeconds).toBe(7 * 24 * 60 * 60);
        expect(allianceInviteLimit).toBe(50);
        for (const setting of ["allianceInviteSeconds", "allianceInviteLimit"]) {
            expect(() => packWith({ [setting]: 0 })).toThrow();
            expect(() => packWith({ [setting]: 1.5 })).toThrow();
        }
    });

    it("has a highest value for both settings, and boots with it", () => {
        for (const [setting, highest] of [
            ["allianceInviteSeconds", 31_536_000],
            ["allianceInviteLimit", 1000],
        ] as const) {
            expect(packWith({ [setting]: highest }).base[setting]).toBe(highest);
            expect(() => packWith({ [setting]: highest + 1 })).toThrow(setting);
        }
    });

    it("needs the invite permission, and names only ranks below the sender's", () => {
        const denied = code("NOT_PERMITTED");

        expect(invite("high", "middle").rankId).toBe("middle");
        expect(() => invite("high", "high")).toThrow(denied);
        expect(() => invite("high", "top")).toThrow(denied);
        for (const byBaseId of ["middle", "top"]) {
            expect(() => invite(byBaseId)).toThrow(denied);
        }
        // Without naming a rank, it is where an approval would put the base too.
        expect(invite("low").rankId).toBe("low");
        expect(() => invite("low", "low")).toThrow(denied);
        expect(() => invite("leader", "nope")).toThrow(code("UNKNOWN_RANK"));
    });

    it("has no rank in a pack without ranks", () => {
        const plain = packWith({});
        const target = { byBaseId: "leader", baseId: "invited" };

        expect(createInvite(plain, founded, target, start).rankId).toBeNull();
        expect(() => createInvite(plain, founded, { ...target, rankId: "low" }, start)).toThrow(
            code("UNKNOWN_RANK")
        );
    });

    it("counts until the moment it expires", () => {
        const sent = invite("leader");

        expect(isPending(sent, at(59))).toBe(true);
        expect(isPending(sent, at(60))).toBe(false);
        expect(isPending(null, start)).toBe(false);
        expect(() => requirePending(sent, at(59))).not.toThrow();
        expect(() => requirePending(sent, at(60))).toThrow(code("UNKNOWN_INVITE"));
        expect(() => requirePending(null, start)).toThrow(code("UNKNOWN_INVITE"));
    });

    it("needs room among the alliance's other invites", () => {
        expect(() => requireInviteRoom(pack, 1)).not.toThrow();
        expect(() => requireInviteRoom(pack, 2)).toThrow(code("INVITE_LIMIT_REACHED"));
    });

    it("is reported with its terms", () => {
        expect(invitedReport("r", invite("high", "middle"))).toEqual({
            id: "r",
            type: "alliance.invited",
            at: start,
            payload: {
                allianceId: "x",
                byBaseId: "high",
                rankId: "middle",
                expiresAt: at(60).toISOString(),
            },
            read: false,
        });
    });

    it("lets the base in at its rank, or the lowest when the pack no longer has that one", () => {
        expect(landingAt("high")).toBe("high");
        expect(landingAt("gone")).toBe("low");
        expect(landingAt(null)).toBe("low");
        expect(() => joinAlliance(pack, alliance, "invited", start, "middle")).toThrow(
            code("RANK_FULL")
        );
    });
});
