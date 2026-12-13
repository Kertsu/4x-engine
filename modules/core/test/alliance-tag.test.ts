import { describe, expect, it } from "vitest";

import { allianceTag, parseContentPack } from "../src/index.js";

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
