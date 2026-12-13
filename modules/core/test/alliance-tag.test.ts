import { describe, expect, it } from "vitest";

import {
    allianceTag,
    changeAllianceIdentity,
    createAlliance,
    parseContentPack,
} from "../src/index.js";

const files = {
    resources: [{ id: "supply", baseStorage: 100 }],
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
                changeAllianceIdentity(rules, long, "a", { name: "Y", tag: "LONGTAG" })
            ).toMatchObject({
                name: "Y",
                tag: "LONGTAG",
            });
        }
        expect(() => changeAllianceIdentity(tagged, long, "a", { tag: "longtag" })).toThrow(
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
        expect(changeAllianceIdentity(tagged, founded, "a", { tag: "ab" }).tag).toBe("ab");
        expect(changeAllianceIdentity(tagged, founded, "a", { tag: "AB" })).toBe(founded);
        expect(changeAllianceIdentity(tagged, founded, "a", { name: "Y" }).tag).toBe("AB");
        expect(() => changeAllianceIdentity(tagged, founded, "a", { tag: "A" })).toThrow(
            expect.objectContaining({ code: "INVALID_TAG" })
        );
        expect(() => changeAllianceIdentity(tagged, founded, "b", { tag: "CD" })).toThrow(
            expect.objectContaining({ code: "NOT_PERMITTED" })
        );
    });
});
