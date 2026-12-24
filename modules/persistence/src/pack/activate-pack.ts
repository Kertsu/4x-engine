import { isDeepStrictEqual } from "node:util";

import {
    nextRetiredTimes,
    requireBootable,
    type BootOptions,
    type PackVersion,
    type RetiredTimes,
} from "@4x-engine/core";
import { eq, sql } from "drizzle-orm";

import { requireRightClock, type ClockLimit } from "../clock/clock-check.js";
import { PACK_LOCK } from "../config/advisory-locks.js";
import { takeBootTurn } from "../config/boot-turn.js";
import type { Db } from "../config/database.js";
import { packVersions } from "../schema.js";

/**
 * The database's clock, because servers' clocks differ, and always after every other pack, even if
 * that clock went back. The order decides what a downgrade is.
 */
const AFTER_EVERY_OTHER = sql`greatest(
    clock_timestamp(),
    (select max(${packVersions.firstBootedAt}) from ${packVersions}) + interval '1 millisecond'
)`;

/**
 * Makes `pack` the active one of the database, and records it when it is new there. Servers
 * starting together take turns, each in one transaction, so every one is checked against what the
 * one before it left. A refused pack changes nothing.
 *
 * `retired` lists the entries the pack retires, as `<kind>.<id>`. Returns when each was retired
 * (see nextRetiredTimes): the active pack's times are kept for the entries it retired too, and the
 * others get the moment this pack becomes active, by the database's clock. They are saved with the
 * pack, so a server that boots it later, already active, gets the same ones.
 *
 * With `clockLimit`, only a server whose clock is right by it gets to do this. It is asked in this
 * server's turn, however long that took to come: the other servers stop for the new pack, so one
 * that then takes no requests itself would leave nobody who does.
 *
 * Throws the code of a rule the pack breaks on this database (see `findBootProblems`), and
 * `CLOCK_WRONG` for a clock that isn't right.
 */
export async function activatePack(
    db: Db,
    pack: PackVersion,
    options: BootOptions = {},
    retired: ReadonlyArray<string> = [],
    clockLimit?: ClockLimit
): Promise<RetiredTimes> {
    return takeBootTurn(db.$client, PACK_LOCK, (connection) =>
        connection.transaction(async (transaction) => {
            const history = await transaction.select().from(packVersions);

            requireBootable(pack, history, options);
            if (clockLimit) {
                await requireRightClock(transaction, clockLimit);
            }

            const known = history.find(({ hash }) => hash === pack.hash);
            const active = history.find((booted) => booted.active);
            const {
                rows: [{ now }],
            } = await transaction.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
            const times = nextRetiredTimes(retired, timesOf(active?.retiredAt), new Date(now));
            const stored = Object.fromEntries(
                Object.entries(times).map(([key, at]) => [key, at.toISOString()])
            );

            if (known?.active) {
                // A row from before the times or the shape were kept gets them now, once.
                if (
                    !sameTimes(known.retiredAt, stored) ||
                    !isDeepStrictEqual(known.shape, pack.shape)
                ) {
                    await transaction
                        .update(packVersions)
                        .set({ retiredAt: stored, shape: pack.shape })
                        .where(eq(packVersions.hash, pack.hash));
                }
                return times;
            }

            // The old one first: the database refuses two active packs, even for a moment.
            await transaction
                .update(packVersions)
                .set({ active: false })
                .where(eq(packVersions.active, true));
            if (known) {
                await transaction
                    .update(packVersions)
                    .set({ active: true, retiredAt: stored, shape: pack.shape })
                    .where(eq(packVersions.hash, pack.hash));
            } else {
                await transaction.insert(packVersions).values({
                    ...pack,
                    firstBootedAt: AFTER_EVERY_OTHER,
                    active: true,
                    retiredAt: stored,
                });
            }

            return times;
        })
    );
}

function timesOf(stored: Record<string, string> | null | undefined): RetiredTimes {
    return Object.fromEntries(Object.entries(stored ?? {}).map(([key, at]) => [key, new Date(at)]));
}

function sameTimes(stored: Record<string, string> | null, times: Record<string, string>): boolean {
    const keys = Object.keys(times);
    return (
        stored !== null &&
        Object.keys(stored).length === keys.length &&
        keys.every((key) => stored[key] === times[key])
    );
}
