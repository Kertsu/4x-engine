import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    anchorsOverlapping,
    clampViewport,
    DomainError,
    isInViewport,
    parseContentPack,
    requireValidViewport,
    requireViewportArea,
    wholeMap,
} from "../src/index.js";

const map = { width: 20, height: 10, baseSize: 2 };

const codeOf = (action: () => void) => {
    try {
        action();
    } catch (error) {
        return error instanceof DomainError ? error.code : String(error);
    }
    return null;
};

describe("viewports", () => {
    it("takes whole numbers from 0 for the corner and from 1 for the size", () => {
        expect(codeOf(() => requireValidViewport({ x: 0, y: 0, width: 1, height: 1 }))).toBe(null);
        const invalid = [
            { x: -1, y: 0, width: 1, height: 1 },
            { x: 0, y: -1, width: 1, height: 1 },
            { x: 0, y: 0, width: 0, height: 1 },
            { x: 0, y: 0, width: 1, height: 0 },
            { x: 0.5, y: 0, width: 1, height: 1 },
            { x: 0, y: 0, width: 1.5, height: 1 },
            { x: Number.NaN, y: 0, width: 1, height: 1 },
            { x: 2 ** 53, y: 0, width: 1, height: 1 },
            { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 1 },
        ];
        for (const viewport of invalid) {
            expect({ viewport, code: codeOf(() => requireValidViewport(viewport)) }).toEqual({
                viewport,
                code: "INVALID_VIEWPORT",
            });
        }
    });

    it("clamps to the map, and is empty wholly past its right or bottom edge", () => {
        expect(clampViewport(map, { x: 18, y: 8, width: 5, height: 5 })).toEqual({
            x: 18,
            y: 8,
            width: 2,
            height: 2,
        });
        expect(clampViewport(map, { x: 0, y: 0, width: 2 ** 53 - 1, height: 2 ** 53 - 1 })).toEqual(
            wholeMap(map)
        );
        const outside = clampViewport(map, { x: 20, y: 3, width: 4, height: 4 });
        expect(outside.width).toBe(0);
        expect(anchorsOverlapping(map, outside)).toBe(null);
    });

    it("counts tiles after clamping against the cap", () => {
        const capped = { ...map, maxViewportArea: 4 };
        const past = clampViewport(capped, { x: 18, y: 8, width: 100, height: 100 });
        expect(codeOf(() => requireViewportArea(capped, past))).toBe(null);
        expect(codeOf(() => requireViewportArea(capped, { x: 0, y: 0, width: 5, height: 1 }))).toBe(
            "VIEWPORT_TOO_LARGE"
        );
        expect(codeOf(() => requireViewportArea(capped, wholeMap(capped)))).toBe(
            "VIEWPORT_TOO_LARGE"
        );
        expect(codeOf(() => requireViewportArea(map, wholeMap(map)))).toBe(null);
    });

    it("holds a tile from its corner up to, not including, its right and bottom edge", () => {
        const viewport = { x: 4, y: 2, width: 3, height: 2 };
        expect(isInViewport({ x: 4, y: 2 }, viewport)).toBe(true);
        expect(isInViewport({ x: 6, y: 3 }, viewport)).toBe(true);
        expect(isInViewport({ x: 7, y: 3 }, viewport)).toBe(false);
        expect(isInViewport({ x: 6, y: 4 }, viewport)).toBe(false);
        expect(isInViewport({ x: 3, y: 2 }, viewport)).toBe(false);
    });

    it("takes the bases whose footprint reaches in, from left and above too", () => {
        // A 2 × 2 base anchored at (3, 1) covers x 3–4 and y 1–2, so it reaches (4, 2).
        expect(anchorsOverlapping(map, { x: 4, y: 2, width: 3, height: 2 })).toEqual({
            minX: 3,
            maxX: 6,
            minY: 1,
            maxY: 3,
        });
    });
});

describe("maxViewportArea", () => {
    const dir = new URL("../../../content/fixture/", import.meta.url);
    const load = (file: string) => JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    const files = {
        resources: load("resources.json"),
        buildings: load("buildings.json"),
        units: load("units.json"),
        encounters: load("encounters.json"),
        items: load("items.json"),
        map: load("map.json"),
    };

    it("is optional, and a whole number of tiles from 1 when set", () => {
        expect(parseContentPack(files).map.maxViewportArea).toBeUndefined();
        expect(
            parseContentPack({ ...files, map: { ...files.map, maxViewportArea: 400 } }).map
                .maxViewportArea
        ).toBe(400);
        for (const maxViewportArea of [0, -1, 1.5, "400", 2 ** 53]) {
            expect(() =>
                parseContentPack({ ...files, map: { ...files.map, maxViewportArea } })
            ).toThrow(/maxViewportArea/);
        }
    });
});
