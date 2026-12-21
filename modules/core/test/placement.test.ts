import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    candidateBlocks,
    DomainError,
    EDGE_BAND,
    foundingBlocks,
    parseContentPack,
    placeBase,
    type BlockArea,
    type ContentPack,
    type Tile,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string) => JSON.parse(readFileSync(new URL(file, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
};

/** A varied, fixed set of UUID-shaped base ids, independent of the placement hash. */
const placementSeeds = Array.from({ length: 200 }, (_, index) => {
    const digits = createHash("sha256").update(`placement:${index}`).digest("hex");
    return `${digits.slice(0, 8)}-${digits.slice(8, 12)}-4${digits.slice(13, 16)}-8${digits.slice(17, 20)}-${digits.slice(20, 32)}`;
});

function packWithMap(map: Partial<ContentPack["map"]>): ContentPack {
    return parseContentPack({
        ...files,
        map: { width: 10, height: 10, secondsPerTile: 1, baseSize: 1, spawns: [], ...map },
    });
}

const key = ({ x, y }: Tile) => `${x},${y}`;

/** Every block anchor of the map, in row-major order, with its rings from the edge. */
function blocksOf({ map }: ContentPack) {
    const columns = Math.floor(map.width / map.baseSize);
    const rows = Math.floor(map.height / map.baseSize);
    const blocks: Array<Tile & { rings: number }> = [];
    for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
            blocks.push({
                x: column * map.baseSize,
                y: row * map.baseSize,
                rings: Math.min(column, row, columns - 1 - column, rows - 1 - row),
            });
        }
    }

    return blocks;
}

function inArea(pack: ContentPack, area: BlockArea): Array<string> {
    return blocksOf(pack)
        .filter(({ rings }) => area === "whole" || rings < EDGE_BAND === (area === "edge"))
        .map(key);
}

const code = (work: () => unknown) => {
    try {
        work();
    } catch (error) {
        if (error instanceof DomainError) {
            return error.code;
        }
        throw error;
    }
    return undefined;
};

describe("candidateBlocks", () => {
    const shapes = {
        "square, 1 × 1 blocks": { width: 10, height: 10, baseSize: 1 },
        "wide, 2 × 2 blocks, leftover strips": { width: 25, height: 13, baseSize: 2 },
        "too small for an inside": { width: 4, height: 9, baseSize: 1 },
        "one block": { width: 3, height: 3, baseSize: 2 },
        "an inside of one block": { width: 5, height: 5, baseSize: 1 },
    };

    for (const [name, map] of Object.entries(shapes)) {
        it(`visits every block of each area once: ${name}`, () => {
            const pack = packWithMap(map);
            for (const area of ["edge", "inner", "whole"] as const) {
                for (const seed of ["a", "b", "base-x", placementSeeds[0]]) {
                    const sequence = [...candidateBlocks(pack.map, area, seed)].map(key);
                    expect(sequence.toSorted()).toEqual(inArea(pack, area).toSorted());
                }
            }
        });
    }

    it("gives the same sequence for the same seed", () => {
        const { map } = packWithMap({ width: 40, height: 40 });
        const sequence = (seed: string) => [...candidateBlocks(map, "inner", seed)];

        expect(sequence("seed")).toEqual(sequence("seed"));
        expect(sequence("seed")).not.toEqual(sequence("other seed"));
    });

    it("starts the sequences of different seeds at blocks spread over the area", () => {
        const { map } = packWithMap({ width: 100, height: 100 });
        const starts = placementSeeds.map((seed) => {
            const [first] = candidateBlocks(map, "inner", seed);
            return first;
        });

        // In 9,216 inner blocks, allow a few shared starts but require spread across all quarters.
        expect(new Set(starts.map(key)).size).toBeGreaterThan(190);
        for (const [right, down] of [
            [false, false],
            [true, false],
            [false, true],
            [true, true],
        ]) {
            const quarter = starts.filter(({ x, y }) => x >= 50 === right && y >= 50 === down);
            expect(quarter.length).toBeGreaterThan(20);
        }
    });

    it("steps away from its start instead of along the row", () => {
        const { map } = packWithMap({ width: 100, height: 100 });
        const neighbours = placementSeeds.map((seed) => {
            const [first, second] = candidateBlocks(map, "inner", seed);
            return Math.abs(first.x - second.x) + Math.abs(first.y - second.y) === 1;
        });

        // A step of one block is one of 9,215.
        expect(neighbours.filter(Boolean).length).toBeLessThan(5);
    });
});

describe("foundingBlocks", () => {
    it("lists the whole edge band before the inside, without spawn and node blocks", () => {
        const pack = packWithMap({
            width: 12,
            height: 12,
            baseSize: 2,
            spawns: [
                {
                    id: "edge-spawn",
                    encounterId: "encounter-a",
                    level: 1,
                    x: 1,
                    y: 7,
                    respawnSeconds: 1,
                },
                {
                    id: "inner-spawn",
                    encounterId: "encounter-a",
                    level: 1,
                    x: 5,
                    y: 4,
                    respawnSeconds: 1,
                },
            ],
            nodes: [
                {
                    id: "node",
                    resource: "beta",
                    level: 1,
                    amount: 1,
                    ratePerHour: 1,
                    x: 11,
                    y: 0,
                    respawnSeconds: 1,
                },
            ],
        });
        const blocks = foundingBlocks(pack, "base-x").flatMap((part) => [...part].map(key));
        const edge = inArea(pack, "edge").filter((block) => !["0,6", "10,0"].includes(block));
        const inner = inArea(pack, "inner").filter((block) => block !== "4,4");

        expect(blocks.slice(0, edge.length).toSorted()).toEqual(edge.toSorted());
        expect(blocks.slice(edge.length).toSorted()).toEqual(inner.toSorted());
    });
});

describe("placeBase", () => {
    const pack = packWithMap({ width: 12, height: 12, baseSize: 1 });
    const all = blocksOf(pack);

    it("takes the band's free block while there is one, wherever it is", () => {
        const band = all.filter(({ rings }) => rings < EDGE_BAND);
        for (const free of band) {
            // The inside is empty.
            const occupied = band.filter((block) => key(block) !== key(free));

            expect(placeBase(pack, `edge:${key(free)}`, occupied)).toEqual({
                x: free.x,
                y: free.y,
            });
        }
    });

    it("finds the last free block of a full band anywhere inside, and then refuses", () => {
        for (const free of all.filter(({ rings }) => rings >= EDGE_BAND)) {
            const occupied = all.filter((block) => key(block) !== key(free));

            expect(placeBase(pack, `inner:${key(free)}`, occupied)).toEqual({
                x: free.x,
                y: free.y,
            });
            expect(code(() => placeBase(pack, "c", all))).toBe("MAP_FULL");
        }
    });

    it("starts inside where the base's id points once the band is full, not at one block", () => {
        const band = all.filter(({ rings }) => rings < EDGE_BAND);
        const placed = placementSeeds.slice(0, 50).map((seed) => key(placeBase(pack, seed, band)));

        // 64 inner blocks; one block for all would be the old first-free rule.
        expect(new Set(placed).size).toBeGreaterThan(20);
    });
});
