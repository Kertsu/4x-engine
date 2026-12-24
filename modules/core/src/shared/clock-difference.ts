/** The database's clock, and the server's own right before it asked and right after the answer. */
export type ClockReading = { askedAt: Date; databaseTime: Date; answeredAt: Date };

/** `unknown` when the answer took so long that the clocks may agree and may not. */
export type ClockVerdict = "right" | "wrong" | "unknown";

/** How far the server's clock is ahead of the database's; less than 0 when it is behind. */
export type ClockComparison = { verdict: ClockVerdict; aheadMs: number };

/**
 * Whether the server's clock is at most `maxDifferenceMs` from the database's. The database read
 * its clock somewhere between the question and the answer, so a wait says nothing about the clock:
 * it is wrong only when it was too far off at any moment in between, and right only when it was
 * near enough at all of them.
 *
 * `aheadMs` is the difference if the clock was read halfway.
 */
export function compareClocks(
    { askedAt, databaseTime, answeredAt }: ClockReading,
    maxDifferenceMs: number
): ClockComparison {
    const leastMs = askedAt.getTime() - databaseTime.getTime();
    const mostMs = answeredAt.getTime() - databaseTime.getTime();
    const aheadMs = Math.round((leastMs + mostMs) / 2);

    if (leastMs > maxDifferenceMs || mostMs < -maxDifferenceMs) {
        return { verdict: "wrong", aheadMs };
    }
    const isRight = leastMs >= -maxDifferenceMs && mostMs <= maxDifferenceMs;

    return { verdict: isRight ? "right" : "unknown", aheadMs };
}

/** For people: "7 seconds ahead of the database's clock". */
export function describeDifference(aheadMs: number): string {
    const seconds = Math.round(Math.abs(aheadMs) / 100) / 10;

    return `${seconds} seconds ${aheadMs < 0 ? "behind" : "ahead of"} the database's clock`;
}
