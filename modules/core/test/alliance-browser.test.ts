import { expect, it } from "vitest";

import { allianceSearch, requireCursorOf } from "../src/index.js";

it("trims a search, and takes a blank or missing one as none", () => {
    expect(allianceSearch("  Wolves \t")).toBe("Wolves");
    expect(allianceSearch("   ")).toBeNull();
    expect(allianceSearch("")).toBeNull();
    expect(allianceSearch(undefined)).toBeNull();
});

it("allows 50 characters, counted as code points after trimming", () => {
    const longest = "🐺".repeat(50);

    expect(allianceSearch(` ${longest} `)).toBe(longest);
    expect(() => allianceSearch(`${longest}x`)).toThrow(
        expect.objectContaining({ code: "INVALID_QUERY" })
    );
});

it("refuses a NUL, which Postgres can't compare", () => {
    expect(() => allianceSearch("a\0b")).toThrow(
        expect.objectContaining({ code: "INVALID_QUERY" })
    );
});

it("takes a cursor only with the search it came from", () => {
    expect(() => requireCursorOf("wolves", "wolves")).not.toThrow();
    expect(() => requireCursorOf(null, null)).not.toThrow();
    for (const [search, cursorSearch] of [
        ["wolves", "bears"],
        ["wolves", null],
        [null, "wolves"],
    ]) {
        expect(() => requireCursorOf(search, cursorSearch)).toThrow(
            expect.objectContaining({ code: "INVALID_QUERY" })
        );
    }
});
