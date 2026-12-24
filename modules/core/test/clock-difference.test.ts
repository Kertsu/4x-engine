import { expect, it } from "vitest";

import { compareClocks, describeDifference } from "../src/index.js";

const DAY = 86_400;
const MAX_DIFFERENCE_MS = 5000;

const at = (seconds: number) => new Date(seconds * 1000);

/** Asked and answered at these seconds of the server's clock, and read at 0 of the database's. */
const compare = (askedAt: number, answeredAt: number) =>
    compareClocks(
        { askedAt: at(askedAt), databaseTime: at(0), answeredAt: at(answeredAt) },
        MAX_DIFFERENCE_MS
    );

it.each([
    ["right", 0, 0.01],
    ["right", 3, 3.01],
    ["right", -3.01, -3],
    ["right", 4.99, 5],
    ["right", -5, -4.99],
    ["wrong", 5.001, 5.01],
    ["wrong", -5.01, -5.001],
    ["wrong", DAY, DAY + 0.01],
    ["wrong", -DAY, -DAY + 0.01],
])("is %s when asked at %d s and answered at %d s", (verdict, askedAt, answeredAt) => {
    expect(compare(askedAt, answeredAt).verdict).toBe(verdict);
});

it.each([
    // The question took long, the answer, or both.
    ["unknown", -20, 0],
    ["unknown", 0, 20],
    ["unknown", -20, 20],
    // As long as the difference allowed, it can still be told.
    ["right", -5, 5],
    // Not even the wait explains it.
    ["wrong", DAY, DAY + 20],
    ["wrong", -DAY, -DAY + 20],
])("is %s after a slow answer, asked at %d s and answered at %d s", (verdict, asked, answered) => {
    expect(compare(asked, answered).verdict).toBe(verdict);
});

it("says how far off a clock is, and which way", () => {
    const ahead = compare(DAY - 0.005, DAY + 0.005).aheadMs;
    const behind = compare(-7.255, -7.245).aheadMs;

    expect(describeDifference(ahead)).toBe("86400 seconds ahead of the database's clock");
    expect(describeDifference(behind)).toBe("7.3 seconds behind the database's clock");
});
