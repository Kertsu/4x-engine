import { describe, expect, it } from "vitest";

import {
    allianceTag,
    changeAllianceIdentity,
    chargeIdentityChange,
    createAlliance,
    fileTagChangedReport,
    foundColony,
    parseContentPack,
    questStatuses,
} from "../src/index.js";

const files = {
    resources: [{ id: "supply", defaultStorage: 100 }],
    buildings: [],
    items: [{ id: "token", effect: { type: "unlock", avatar: "basic" } }],
    profile: { avatars: [{ id: "basic", default: true }], bannedNamePatterns: ["bad"] },
};
const withTag = (settings: unknown) =>
    parseContentPack({ ...files, colony: { allianceTag: settings } });
const tagged = withTag({ minLength: 2, maxLength: 4 });
const untagged = parseContentPack(files);

describe("alliance tag settings", () => {
    it("are off unless colony.json sets them", () => {
        expect(untagged.colony.allianceTag).toBeUndefined();
        expect(
            withTag({
                minLength: 2,
                maxLength: 4,
                changeCooldownSeconds: 60,
                changeCost: { resources: { supply: 5 }, items: { token: 1 } },
            }).colony.allianceTag
        ).toEqual({
            minLength: 2,
            maxLength: 4,
            changeCooldownSeconds: 60,
            changeCost: { resources: { supply: 5 }, items: { token: 1 } },
        });
        expect(tagged.colony.allianceTag).toEqual({
            minLength: 2,
            maxLength: 4,
            changeCost: { resources: {}, items: {} },
        });
    });

    it.each([
        [{ minLength: 0, maxLength: 4 }, "minLength"],
        [{ minLength: 2, maxLength: 2.5 }, "maxLength"],
        [{ minLength: 5, maxLength: 4 }, "at least minLength"],
        [{ minLength: 2, maxLength: 4, changeCooldownSeconds: 0 }, "changeCooldownSeconds"],
        [
            { minLength: 2, maxLength: 4, changeCost: { resources: { gold: 1 } } },
            "unknown resource",
        ],
        [{ minLength: 2, maxLength: 4, changeCost: { items: { gem: 1 } } }, "unknown item"],
        [{ minLength: 2, maxLength: 4, changeCost: { resources: { supply: 0 } } }, "changeCost"],
        [{ minLength: 2, maxLength: 4, colour: "red" }, "colour"],
    ])("rejects %j", (settings, message) => {
        expect(() => withTag(settings)).toThrow(message);
    });
});

describe("alliance tags", () => {
    const invalid = expect.objectContaining({ code: "INVALID_TAG" });

    it("accepts Unicode letters and decimal digits, counted in code points, case kept", () => {
        expect(allianceTag(tagged, "aBc1")).toBe("aBc1");
        expect(allianceTag(tagged, "ÄÖ")).toBe("ÄÖ");
        expect(allianceTag(tagged, "狼群")).toBe("狼群");
        expect(allianceTag(tagged, "١٢٣")).toBe("١٢٣");
        // Four code points, eight UTF-16 units.
        expect(allianceTag(tagged, "𝔸𝔹ℂ𝔻")).toBe("𝔸𝔹ℂ𝔻");
    });

    it("refuses other characters, lengths outside the limits, and banned text", () => {
        for (const tag of ["A", "ABCDE", "A B", " AB", "A-B", "A_B", "Ⅻ", "AB!", ""]) {
            expect(() => allianceTag(tagged, tag)).toThrow(invalid);
        }
        expect(() => allianceTag(tagged, "xBADx")).toThrow(invalid);
        expect(() => allianceTag(tagged, "BAD")).toThrow(
            expect.objectContaining({ code: "TAG_NOT_ALLOWED" })
        );
    });

    it("is required when the pack has tags, and refused when it has none", () => {
        expect(() => allianceTag(tagged, undefined)).toThrow(invalid);
        expect(allianceTag(untagged, undefined)).toBeNull();
        expect(() => allianceTag(untagged, "AB")).toThrow(invalid);
    });
});

describe("unchanged tags", () => {
    const t0 = new Date("2026-01-01T00:00:00Z");
    const loose = withTag({ minLength: 2, maxLength: 8 });

    it("pass whatever the pack's rules are now, so a rename still goes through", () => {
        const long = createAlliance(
            loose,
            { id: "x", name: "X", groupId: null, tag: "LONGTAG" },
            "a",
            t0
        );
        for (const rules of [tagged, untagged]) {
            expect(
                changeAllianceIdentity(rules, long, "a", { name: "Y", tag: "LONGTAG" }, t0)
            ).toMatchObject({
                name: "Y",
                tag: "LONGTAG",
            });
        }
        expect(() => changeAllianceIdentity(tagged, long, "a", { tag: "longtag" }, t0)).toThrow(
            expect.objectContaining({ code: "INVALID_TAG" })
        );
    });
});

describe("tagged alliances", () => {
    const t0 = new Date("2026-01-01T00:00:00Z");
    const found = (tag?: string) =>
        createAlliance(tagged, { id: "x", name: "X", groupId: null, tag }, "a", t0);

    it("are founded with a valid tag", () => {
        expect(found("Ab1").tag).toBe("Ab1");
        expect(() => found()).toThrow(expect.objectContaining({ code: "INVALID_TAG" }));
        expect(
            createAlliance(untagged, { id: "x", name: "X", groupId: null }, "a", t0).tag
        ).toBeNull();
    });

    it("change their tag, case-only included, and an unchanged tag is a no-op", () => {
        const founded = found("AB");
        expect(changeAllianceIdentity(tagged, founded, "a", { tag: "ab" }, t0).tag).toBe("ab");
        expect(changeAllianceIdentity(tagged, founded, "a", { tag: "AB" }, t0)).toBe(founded);
        expect(changeAllianceIdentity(tagged, founded, "a", { name: "Y" }, t0).tag).toBe("AB");
        expect(() => changeAllianceIdentity(tagged, founded, "a", { tag: "A" }, t0)).toThrow(
            expect.objectContaining({ code: "INVALID_TAG" })
        );
        expect(() => changeAllianceIdentity(tagged, founded, "b", { tag: "CD" }, t0)).toThrow(
            expect.objectContaining({ code: "NOT_PERMITTED" })
        );
    });
});

describe("alliance identity changes", () => {
    const t0 = new Date("2026-01-01T00:00:00Z");
    const later = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
    const costly = parseContentPack({
        ...files,
        resources: [{ id: "supply", starting: 12, defaultStorage: 100 }],
        colony: {
            allianceTag: {
                minLength: 2,
                maxLength: 4,
                changeCooldownSeconds: 60,
                changeCost: { resources: { supply: 5 }, items: { token: 1 } },
            },
        },
        quests: {
            quests: [
                {
                    id: "retag",
                    reset: "none",
                    steps: [
                        {
                            count: {
                                on: "alliance.tagChanged",
                                where: { oldTag: "AB", newTag: "ab" },
                                points: 1,
                            },
                            target: 1,
                            reward: { resources: { supply: 1 } },
                        },
                    ],
                },
            ],
        },
    });
    const founded = createAlliance(
        costly,
        { id: "x", name: "X", groupId: null, tag: "AB" },
        "a",
        t0
    );
    const colony = {
        ...foundColony(costly, { id: "a", accountId: "account" }, t0),
        items: { token: 2 },
    };

    it("start no cooldown in a pack without tags, so enabling one later doesn't block", () => {
        const plain = createAlliance(untagged, { id: "p", name: "P", groupId: null }, "a", t0);
        const renamed = changeAllianceIdentity(untagged, plain, "a", { name: "Q" }, t0);
        expect(renamed).toMatchObject({ name: "Q", identityChangedAt: null });
        expect(changeAllianceIdentity(costly, renamed, "a", { tag: "QQ" }, later(1)).tag).toBe(
            "QQ"
        );
    });

    it("start one cooldown per change, whatever it changes", () => {
        expect(founded.identityChangedAt).toBeNull();
        const both = changeAllianceIdentity(
            costly,
            founded,
            "a",
            { name: "Y", tag: "CD" },
            later(1)
        );
        expect(both).toMatchObject({ name: "Y", tag: "CD", identityChangedAt: later(1) });

        const cooling = expect.objectContaining({ code: "IDENTITY_COOLDOWN" });
        expect(() => changeAllianceIdentity(costly, both, "a", { name: "Z" }, later(60))).toThrow(
            cooling
        );
        expect(() => changeAllianceIdentity(costly, both, "a", { tag: "EF" }, later(60))).toThrow(
            cooling
        );
        // Unchanged values need no wait.
        expect(changeAllianceIdentity(costly, both, "a", { name: "Y", tag: "CD" }, later(2))).toBe(
            both
        );
        expect(changeAllianceIdentity(costly, both, "a", { tag: "EF" }, later(61)).tag).toBe("EF");
    });

    it("charge the acting colony once, and score a tag change", () => {
        const renamed = changeAllianceIdentity(costly, founded, "a", { name: "Y", tag: "ab" }, t0);
        const charged = chargeIdentityChange(costly, colony, founded, renamed, t0);
        expect(charged.resources.supply).toBe(7);
        expect(charged.items.token).toBe(1);
        expect(questStatuses(costly, charged, t0)[0].steps[0].points).toBe(1);

        const nameOnly = changeAllianceIdentity(costly, founded, "a", { name: "Y" }, t0);
        const unscored = chargeIdentityChange(costly, colony, founded, nameOnly, t0);
        expect(unscored.resources.supply).toBe(7);
        expect(questStatuses(costly, unscored, t0)[0].steps[0].points).toBe(0);
        expect(chargeIdentityChange(costly, colony, founded, founded, t0)).toBe(colony);

        expect(() =>
            chargeIdentityChange(costly, { ...colony, items: {} }, founded, renamed, t0)
        ).toThrow(expect.objectContaining({ code: "INSUFFICIENT_ITEMS" }));
        expect(() =>
            chargeIdentityChange(
                costly,
                { ...colony, resources: { supply: 4 } },
                founded,
                renamed,
                t0
            )
        ).toThrow(expect.objectContaining({ code: "INSUFFICIENT_RESOURCES" }));
    });

    it("file a tag change report", () => {
        const retagged = changeAllianceIdentity(costly, founded, "a", { tag: "ab" }, t0);
        const informed = fileTagChangedReport(colony, {
            reportId: "r",
            alliance: retagged,
            oldTag: "AB",
            byColonyId: "a",
            at: t0,
        });
        expect(informed.reports.at(-1)).toEqual({
            id: "r",
            type: "alliance.tagChanged",
            at: t0,
            read: false,
            payload: { allianceId: "x", oldTag: "AB", newTag: "ab", byColonyId: "a" },
        });
    });
});
