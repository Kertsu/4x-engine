import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    allianceAt,
    changeAllianceIdentity,
    changeJoinSettings,
    cooldownEndsAt,
    createAlliance,
    hasRequirements,
    joinAlliance,
    kickMember,
    leaveAlliance,
    membershipChangeTime,
    membershipPruneBefore,
    parseContentPack,
    requireCooldownOver,
    requireOpen,
    requireRequestsTaken,
    requireRequestTo,
    requireRequirementsMet,
    requireSameWorld,
    MAX_ALLIANCE_DESCRIPTION_LENGTH,
    setDescription,
    setMemberRank,
    setMemberTitle,
    transferLeadership,
    type Alliance,
    type ContentPack,
    type JoinRequest,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
};
const pack = parseContentPack(files);
const capped = parseContentPack({ ...files, base: { allianceSize: 2 } });
const cooling = parseContentPack({ ...files, base: { allianceCooldownSeconds: 60 } });
const t0 = new Date("2026-01-01T00:00:00Z");
const at = (sec: number) => new Date(t0.getTime() + sec * 1000);

/** `byBaseId` approves `request`: it must be allowed to, and the alliance must have room. */
function approveRequest(
    rules: ContentPack,
    alliance: Alliance,
    byBaseId: string,
    request: JoinRequest | null,
    now: Date
): Alliance {
    requireRequestTo(rules, alliance, byBaseId, request);
    return joinAlliance(rules, alliance, request!.baseId, now);
}

describe("alliances", () => {
    const founded = createAlliance(pack, { id: "x", name: "X", worldId: "world" }, "a", t0);

    it("starts with its founder as leader", () => {
        expect(founded.leaderBaseId).toBe("a");
        expect(founded.members.map((m) => m.baseId)).toEqual(["a"]);
    });

    it("trims its name and refuses a blank or banned one", () => {
        const moderated = parseContentPack({
            ...files,
            profile: {
                avatars: [{ id: "basic", default: true }],
                bannedNamePatterns: ["forb[i1]dden"],
            },
        });
        const found = (name: string) =>
            createAlliance(moderated, { id: "n", name, worldId: "world" }, "a", t0);

        expect(found("  Wolves  ").name).toBe("Wolves");
        expect(() => found("   ")).toThrow(expect.objectContaining({ code: "INVALID_NAME" }));
        expect(() => found("The FORB1DDEN ones")).toThrow(
            expect.objectContaining({ code: "NAME_NOT_ALLOWED" })
        );
    });

    it("admits only bases of its own world", () => {
        const inWorld = createAlliance(pack, { id: "g", name: "G", worldId: "red" }, "a", t0);
        expect(inWorld.worldId).toBe("red");
        const wrongWorld = expect.objectContaining({ code: "WRONG_WORLD" });

        expect(() => requireSameWorld(inWorld, "red")).not.toThrow();
        expect(() => requireSameWorld(inWorld, "blue")).toThrow(wrongWorld);
        expect(() => requireSameWorld(founded, "red")).toThrow(wrongWorld);
    });

    it("joins up to the pack's cap", () => {
        const two = joinAlliance(capped, founded, "b", t0);
        expect(two.members.map((m) => m.baseId)).toEqual(["a", "b"]);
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
        const left = leaveAlliance(pack, three, "a")!;
        expect(left.leaderBaseId).toBe("b");
        expect(leaveAlliance(pack, leaveAlliance(pack, left, "b")!, "c")).toBeNull();
        expect(() => leaveAlliance(pack, left, "a")).toThrow(
            expect.objectContaining({ code: "NOT_IN_ALLIANCE" })
        );
    });

    it("lets only the leader kick another member", () => {
        const two = joinAlliance(pack, founded, "b", t0);
        expect(kickMember(pack, two, "a", "b").members.map((m) => m.baseId)).toEqual(["a"]);
        expect(() => kickMember(pack, two, "b", "a")).toThrow(
            expect.objectContaining({ code: "NOT_PERMITTED" })
        );
        expect(() => kickMember(pack, two, "a", "a")).toThrow(
            expect.objectContaining({ code: "UNKNOWN_MEMBER" })
        );
        expect(() => kickMember(pack, two, "a", "z")).toThrow(
            expect.objectContaining({ code: "UNKNOWN_MEMBER" })
        );
    });

    it("admits a base only when the leader approves its request to this alliance", () => {
        const request = { baseId: "b", allianceId: "x", requestedAt: t0 };
        const two = approveRequest(capped, founded, "a", request, at(5));
        expect(two.members).toEqual([
            { baseId: "a", joinedAt: t0, rankId: null, titleId: null },
            { baseId: "b", joinedAt: at(5), rankId: null, titleId: null },
        ]);
        expect(() => approveRequest(pack, two, "b", { ...request, baseId: "c" }, t0)).toThrow(
            expect.objectContaining({ code: "NOT_PERMITTED" })
        );
        expect(() => approveRequest(pack, founded, "a", null, t0)).toThrow(
            expect.objectContaining({ code: "UNKNOWN_REQUEST" })
        );
        expect(() =>
            approveRequest(pack, founded, "a", { ...request, allianceId: "y" }, t0)
        ).toThrow(expect.objectContaining({ code: "UNKNOWN_REQUEST" }));
        expect(() => approveRequest(capped, two, "a", { ...request, baseId: "c" }, t0)).toThrow(
            expect.objectContaining({ code: "ALLIANCE_FULL" })
        );
    });

    it("answers who was in which alliance at a moment, from the history", () => {
        const history = [
            { baseId: "a", allianceId: "x", joinedAt: at(0), leftAt: at(100) },
            { baseId: "a", allianceId: "y", joinedAt: at(150), leftAt: null },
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

    it("dates a change after the last one, and what is saved for whoever works with it", () => {
        const settledTo = new Map([
            ["a", at(12)],
            ["b", at(20)],
        ]);

        expect(membershipChangeTime(at(10), [], settledTo, [])).toEqual(at(10));
        expect(membershipChangeTime(at(10), [at(5), at(14), at(11)], settledTo, [])).toEqual(
            at(14)
        );
        expect(membershipChangeTime(at(10), [at(14)], settledTo, ["a"])).toEqual(at(14));
        expect(membershipChangeTime(at(10), [at(14)], settledTo, ["a", "b"])).toEqual(at(20));
    });

    describe("cooldown", () => {
        const history = [
            { baseId: "a", allianceId: "x", joinedAt: at(0), leftAt: at(100) },
            { baseId: "a", allianceId: "y", joinedAt: at(110), leftAt: at(200) },
            { baseId: "b", allianceId: "x", joinedAt: at(0), leftAt: at(500) },
            { baseId: "c", allianceId: "x", joinedAt: at(0), leftAt: null },
        ];
        const check =
            (baseId: string, now: Date, p = cooling) =>
            () =>
                requireCooldownOver(p, history, baseId, now);

        it("runs from the latest stint's end, whatever ended it", () => {
            expect(cooldownEndsAt(cooling, history, "a")).toEqual(at(260));
            expect(check("a", at(259))).toThrow(
                expect.objectContaining({ code: "ALLIANCE_COOLDOWN" })
            );
            // Free from the very moment it ends.
            expect(check("a", at(260))).not.toThrow();
        });

        it("doesn't hold a base that never left, or any base without the setting", () => {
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
            earliestWaitingArrival: null,
            frozenThrough: at(5000),
        };

        it("keeps every stint that ended within the cooldown", () => {
            // Cooldown 60 s at 1030: a stint that ended at 970 still holds its base until 1030.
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
            expect(
                membershipPruneBefore(pack, at(2000), {
                    ...limits,
                    earliestWaitingArrival: at(500),
                })
            ).toEqual(at(500));
        });

        it("keeps the stints a freeze may still ask about", () => {
            const freezing = { ...limits, frozenThrough: at(400) };
            expect(membershipPruneBefore(pack, at(2000), freezing)).toEqual(at(400));
            // Before any freeze, every stint may matter to one.
            const unfrozen = { ...limits, frozenThrough: null };
            expect(membershipPruneBefore(pack, at(2000), unfrozen)).toEqual(new Date(0));
        });
    });
});

const withBase = (base: object) => () => parseContentPack({ ...files, base });

describe("alliance ranks in the pack", () => {
    const invalid = expect.objectContaining({ code: "INVALID_CONTENT_PACK" });

    it("defaults to no ranks or titles", () => {
        expect(pack.base.allianceRanks).toEqual([]);
        expect(pack.base.allianceTitles).toEqual([]);
    });

    it("accepts ranks lowest first, with caps, permissions and titles", () => {
        const parsed = withBase({
            allianceRanks: [{ id: "low" }, { id: "high", cap: 2, permissions: ["kick"] }],
            allianceTitles: [{ id: "seat", seats: 1, minRank: "high" }],
        })();
        expect(parsed.base.allianceRanks).toEqual([
            { id: "low", permissions: [] },
            { id: "high", cap: 2, permissions: ["kick"] },
        ]);
    });

    it("rejects duplicate ids, bad caps, unknown permissions and unknown minRank", () => {
        expect(withBase({ allianceRanks: [{ id: "a" }, { id: "a" }] })).toThrow(invalid);
        expect(withBase({ allianceRanks: [{ id: "a", cap: 0 }] })).toThrow(invalid);
        expect(withBase({ allianceRanks: [{ id: "a", cap: 1.5 }] })).toThrow(invalid);
        expect(withBase({ allianceRanks: [{ id: "a", permissions: ["fly"] }] })).toThrow(invalid);
        expect(withBase({ allianceRanks: [{ id: "a", permissions: ["kick", "kick"] }] })).toThrow(
            invalid
        );
        expect(
            withBase({
                allianceTitles: [
                    { id: "t", seats: 1 },
                    { id: "t", seats: 1 },
                ],
            })
        ).toThrow(invalid);
        expect(withBase({ allianceTitles: [{ id: "t", seats: 0 }] })).toThrow(invalid);
        expect(
            withBase({
                allianceRanks: [{ id: "a" }],
                allianceTitles: [{ id: "t", seats: 1, minRank: "b" }],
            })
        ).toThrow(invalid);
    });
});

const rankOf = (alliance: Alliance, baseId: string) =>
    alliance.members.find((m) => m.baseId === baseId)?.rankId;

describe("alliance ranks", () => {
    const ranked = parseContentPack({
        ...files,
        base: {
            allianceRanks: [
                { id: "r1" },
                { id: "r2", cap: 1 },
                { id: "r3", cap: 2, permissions: ["kick", "approveRequests"] },
                { id: "r4", cap: 1, permissions: ["editIdentity", "editJoinSettings"] },
            ],
            allianceTitles: [{ id: "officer", seats: 1, minRank: "r3" }],
        },
    });
    const denied = expect.objectContaining({ code: "NOT_PERMITTED" });
    /** Leader "a", then "b", "c", "d" at r1, joined a second apart. */
    const four = ["b", "c", "d"].reduce(
        (alliance, baseId, index) => joinAlliance(ranked, alliance, baseId, at(index + 1)),
        createAlliance(pack, { id: "x", name: "X", worldId: "world" }, "a", t0)
    );
    const promote = (alliance: Alliance, baseId: string, rankId: string) =>
        setMemberRank(ranked, alliance, "a", baseId, rankId);

    const needing = (minPower: number | null) => ({ ...four, requirements: { minPower } });

    it("admits at the lowest rank, and the leader has none", () => {
        expect(four.members.map((m) => m.rankId)).toEqual([null, "r1", "r1", "r1"]);
    });

    it("lets only the leader set ranks, up to each rank's cap", () => {
        const promoted = promote(four, "b", "r2");
        expect(rankOf(promoted, "b")).toBe("r2");
        expect(() => promote(promoted, "c", "r2")).toThrow(
            expect.objectContaining({ code: "RANK_FULL" })
        );
        expect(rankOf(promote(promoted, "b", "r2"), "b")).toBe("r2");
        expect(() => setMemberRank(ranked, promoted, "b", "c", "r1")).toThrow(denied);
        expect(() => promote(four, "b", "nope")).toThrow(
            expect.objectContaining({ code: "UNKNOWN_RANK" })
        );
        expect(() => promote(four, "a", "r1")).toThrow(
            expect.objectContaining({ code: "UNKNOWN_MEMBER" })
        );
    });

    it("rejects a join when the lowest rank is full", () => {
        const tight = parseContentPack({
            ...files,
            base: { allianceRanks: [{ id: "r1", cap: 1 }] },
        });
        const two = joinAlliance(
            tight,
            createAlliance(pack, { id: "x", name: "X", worldId: "world" }, "a", t0),
            "b",
            t0
        );
        expect(() => joinAlliance(tight, two, "c", t0)).toThrow(
            expect.objectContaining({ code: "RANK_FULL" })
        );
    });

    it("grants kick and approval by rank, and kicks only lower ranks", () => {
        const officers = promote(promote(promote(four, "b", "r3"), "c", "r3"), "d", "r2");
        expect(() => kickMember(ranked, four, "b", "c")).toThrow(denied);
        expect(kickMember(ranked, officers, "b", "d").members).toHaveLength(3);
        expect(() => kickMember(ranked, officers, "b", "c")).toThrow(denied);
        expect(() => kickMember(ranked, officers, "b", "a")).toThrow(denied);

        const request = { baseId: "e", allianceId: "x", requestedAt: t0 };
        expect(approveRequest(ranked, officers, "b", request, t0).members).toHaveLength(5);
        expect(() => approveRequest(ranked, officers, "d", request, t0)).toThrow(denied);
    });

    it("lets the leader or an editJoinSettings rank say who may join, by request at first", () => {
        expect(four.joinPolicy).toBe("request");
        const promoted = promote(four, "b", "r4");
        const open = changeJoinSettings(ranked, promoted, "b", { joinPolicy: "open" });
        expect(open).toEqual({ ...promoted, joinPolicy: "open" });
        expect(changeJoinSettings(ranked, open, "a", { joinPolicy: "closed" }).joinPolicy).toBe(
            "closed"
        );
        expect(changeJoinSettings(ranked, open, "a", { joinPolicy: "open" })).toBe(open);
        expect(changeJoinSettings(ranked, open, "a", {})).toBe(open);
        expect(() => changeJoinSettings(ranked, open, "c", {})).toThrow(denied);
    });

    it("takes joins only when open, and requests unless closed", () => {
        const closed = expect.objectContaining({ code: "ALLIANCE_CLOSED" });

        expect(() => requireOpen({ ...four, joinPolicy: "open" })).not.toThrow();
        expect(() => requireOpen(four)).toThrow(
            expect.objectContaining({ code: "ALLIANCE_NOT_OPEN" })
        );
        expect(() => requireOpen({ ...four, joinPolicy: "closed" })).toThrow(closed);
        expect(() => requireRequestsTaken({ ...four, joinPolicy: "open" })).not.toThrow();
        expect(() => requireRequestsTaken(four)).not.toThrow();
        expect(() => requireRequestsTaken({ ...four, joinPolicy: "closed" })).toThrow(closed);
    });

    it("changes the requirements and the policy each on its own, with none at first", () => {
        expect(four.requirements).toEqual({ minPower: null });
        const strict = changeJoinSettings(ranked, four, "a", { requirements: { minPower: 5 } });
        expect(strict).toEqual({ ...four, requirements: { minPower: 5 } });

        const open = changeJoinSettings(ranked, strict, "a", { joinPolicy: "open" });
        expect(open).toEqual({ ...strict, joinPolicy: "open" });
        for (const requirements of [undefined, {}, { minPower: 5 }]) {
            expect(changeJoinSettings(ranked, open, "a", { requirements })).toBe(open);
        }
        const cleared = changeJoinSettings(ranked, open, "a", { requirements: { minPower: null } });
        expect(cleared).toEqual({ ...four, joinPolicy: "open" });
        expect(() =>
            changeJoinSettings(ranked, four, "b", { requirements: { minPower: 5 } })
        ).toThrow(denied);
    });

    it("asks for the least power, and for nothing at null or 0", () => {
        const notMet = expect.objectContaining({ code: "REQUIREMENTS_NOT_MET" });

        expect(() => requireRequirementsMet(needing(5), 4.999)).toThrow(notMet);
        expect(() => requireRequirementsMet(needing(5), 5)).not.toThrow();
        for (const minPower of [null, 0]) {
            expect(() => requireRequirementsMet(needing(minPower), 0)).not.toThrow();
        }
        expect([null, 0, 1].map((minPower) => hasRequirements(needing(minPower)))).toEqual([
            false,
            false,
            true,
        ]);
    });

    it("gives titles to members of the minimum rank, up to the seats", () => {
        const officers = promote(promote(four, "b", "r3"), "c", "r3");
        expect(() => setMemberTitle(ranked, four, "a", "b", "officer")).toThrow(
            expect.objectContaining({ code: "RANK_TOO_LOW" })
        );
        const titled = setMemberTitle(ranked, officers, "a", "b", "officer");
        expect(titled.members.find((m) => m.baseId === "b")?.titleId).toBe("officer");
        expect(() => setMemberTitle(ranked, titled, "a", "c", "officer")).toThrow(
            expect.objectContaining({ code: "TITLE_FULL" })
        );
        expect(() => setMemberTitle(ranked, titled, "b", "c", "officer")).toThrow(denied);
        expect(() => setMemberTitle(ranked, titled, "a", "c", "nope")).toThrow(
            expect.objectContaining({ code: "UNKNOWN_TITLE" })
        );

        // Taking the title away, or demoting below its minimum rank, frees the seat.
        const cleared = setMemberTitle(ranked, titled, "a", "b", null);
        expect(setMemberTitle(ranked, cleared, "a", "c", "officer").members).toHaveLength(4);
        const demoted = promote(titled, "b", "r1");
        expect(demoted.members.find((m) => m.baseId === "b")?.titleId).toBeNull();
    });

    it("hands a leaving leader's seat to the highest rank, then the longest-standing", () => {
        const promoted = promote(promote(four, "d", "r3"), "c", "r3");
        const after = leaveAlliance(ranked, promoted, "a")!;
        expect(after.leaderBaseId).toBe("c");
        expect(rankOf(after, "c")).toBeNull();
        expect(leaveAlliance(ranked, four, "a")!.leaderBaseId).toBe("b");
    });

    it("hands the lead over by choice, swapping ranks", () => {
        const titled = setMemberTitle(ranked, promote(four, "c", "r3"), "a", "c", "officer");
        const handed = transferLeadership(titled, "a", "c");
        expect(handed.leaderBaseId).toBe("c");
        expect(handed.members.map((m) => [m.rankId, m.titleId])).toEqual([
            ["r3", null],
            ["r1", null],
            [null, null],
            ["r1", null],
        ]);
        expect(() => transferLeadership(handed, "a", "b")).toThrow(denied);
        expect(() => transferLeadership(handed, "c", "c")).toThrow(
            expect.objectContaining({ code: "UNKNOWN_MEMBER" })
        );
        expect(() => transferLeadership(handed, "c", "z")).toThrow(
            expect.objectContaining({ code: "UNKNOWN_MEMBER" })
        );
    });

    it("lets only the leader set a description, up to the length cap", () => {
        const longest = "x".repeat(MAX_ALLIANCE_DESCRIPTION_LENGTH);
        expect(four.description).toBe("");
        expect(setDescription(four, "a", longest).description).toBe(longest);
        expect(() => setDescription(four, "a", `${longest}x`)).toThrow(
            expect.objectContaining({ code: "DESCRIPTION_TOO_LONG" })
        );
        expect(() => setDescription(four, "b", "hi")).toThrow(denied);
    });

    it("frees a leaving member's rank, and a rejoin starts at the lowest", () => {
        const promoted = promote(four, "b", "r2");
        const rejoined = joinAlliance(ranked, leaveAlliance(ranked, promoted, "b")!, "b", at(9));
        expect(rankOf(rejoined, "b")).toBe("r1");
        expect(rankOf(promote(rejoined, "c", "r2"), "c")).toBe("r2");
    });

    it("lets the leader or an editIdentity rank rename, case-only changes included", () => {
        const editor = promote(four, "b", "r4");
        const rename = (alliance: Alliance, byBaseId: string, name: string) =>
            changeAllianceIdentity(ranked, alliance, byBaseId, { name }, t0);

        expect(rename(four, "a", "  Wolves ").name).toBe("Wolves");
        expect(rename(editor, "b", "x").name).toBe("x");
        expect(() => rename(four, "b", "Wolves")).toThrow(denied);
        expect(() => rename(four, "a", " ")).toThrow(
            expect.objectContaining({ code: "INVALID_NAME" })
        );
        // Unchanged is a no-op, but still needs the permission.
        expect(rename(four, "a", " X ")).toBe(four);
        expect(() => rename(four, "c", "X")).toThrow(denied);
        expect(changeAllianceIdentity(ranked, four, "a", {}, t0)).toBe(four);
    });
});
