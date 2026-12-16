import { expect, it } from "vitest";

import { floorPercentOf } from "../src/index.js";

it("takes a percent of a large whole number exactly", () => {
    // In floating point, value × 100 / 100 gives each of these one more or one less.
    for (const value of [9_007_199_254_740_953, 360_289_791_195_533, 6_751_027_051_675_943]) {
        expect(floorPercentOf(value, 100)).toBe(value);
    }
    // 6 751 027 051 675 943 × 1.125 is 7 594 905 433 135 435.875.
    expect(floorPercentOf(6_751_027_051_675_943, 112.5)).toBe(7_594_905_433_135_435);
    expect(floorPercentOf(7, 1.5e-7)).toBe(0);
    expect(floorPercentOf(200_000_000, 1.5e-7)).toBe(0);
    expect(floorPercentOf(2_000_000_000, 1.5e-7)).toBe(3);
    expect(floorPercentOf(0, 250)).toBe(0);
    expect(floorPercentOf(17, 0)).toBe(0);
});

it("gives the nearest number past the largest safe whole number", () => {
    expect(floorPercentOf(Number.MAX_SAFE_INTEGER, 200)).toBe(18_014_398_509_481_982);
    expect(floorPercentOf(Number.MAX_SAFE_INTEGER, 1e9 + 100)).toBe(
        Number((BigInt(Number.MAX_SAFE_INTEGER) * 1_000_000_100n) / 100n)
    );
});
