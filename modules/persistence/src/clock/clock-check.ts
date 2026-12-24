import {
    CommonErrors,
    compareClocks,
    describeDifference,
    type Clock,
    type ClockComparison,
    type ClockReading,
} from "@4x-engine/core";
import { sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";

/** The server's clock, and how far it may be from the database's. */
export type ClockLimit = { clock: Clock; maxDifferenceMs: number };

/** How often requireRightClock asks at most, when an answer takes too long to tell. */
const MAX_CLOCK_READS = 3;

/**
 * The database's clock, in milliseconds since 1970: a number reads the same whatever time zone and
 * date style the database is set to.
 */
export const DATABASE_TIME_MS = sql<number>`(extract(epoch from clock_timestamp()) * 1000)::float8`;

/** Runs `ask`, which reads the database's clock, and notes the server's before and after it. */
export async function readClocks<T extends { databaseMs: number }>(
    clock: Clock,
    ask: () => Promise<T>
): Promise<{ answer: T; reading: ClockReading }> {
    const askedAt = clock.now();
    const answer = await ask();
    const answeredAt = clock.now();

    return { answer, reading: { askedAt, databaseTime: new Date(answer.databaseMs), answeredAt } };
}

/**
 * Throws `CLOCK_WRONG` when the server's clock is further from the database's than `limit` allows,
 * and when that can't be told, as every answer took too long.
 */
export async function requireRightClock(
    executor: Pick<Executor, "execute">,
    { clock, maxDifferenceMs }: ClockLimit
): Promise<void> {
    let comparison: ClockComparison | undefined;
    for (let read = 0; read < MAX_CLOCK_READS; read += 1) {
        const { reading } = await readClocks(clock, async () => {
            const { rows } = await executor.execute<{ databaseMs: number }>(
                sql`select ${DATABASE_TIME_MS} as "databaseMs"`
            );
            return rows[0];
        });
        comparison = compareClocks(reading, maxDifferenceMs);
        if (comparison.verdict === "right") {
            return;
        }
        if (comparison.verdict === "wrong") {
            break;
        }
    }

    throw CommonErrors.CLOCK_WRONG(
        comparison?.verdict === "wrong"
            ? `this server's clock is ${describeDifference(comparison.aheadMs)}`
            : "the database answers too slowly to compare this server's clock with its own"
    );
}
