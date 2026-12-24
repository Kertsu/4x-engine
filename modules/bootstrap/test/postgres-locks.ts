import type { BaseRepository, Repositories } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import { expect } from "vitest";

import { WAIT } from "./test-database.js";

/** A copy of an action that waits for the first one. 5 is ACTION_KEY_LOCK_CLASS. */
export const WAITS_FOR_KEY = waitsForAdvisoryLock("classid = 5 and objsubid = 2");

/** The sessions that wait for an advisory lock which `lock` picks from `pg_locks`. */
export function waitsForAdvisoryLock(lock: string): string {
    return `pid in (
        select pid from pg_locks where locktype = 'advisory' and not granted and ${lock}
    )`;
}

type LockTable = "alliances" | "bases";

export async function expectRowLockWaiters(
    database: Connection["db"],
    table: LockTable,
    count: number
) {
    await expect
        .poll(async () => {
            const {
                rows: [row],
            } = await database.execute<{ count: number }>(`
                select count(*)::int as count from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
                and query like '%from "${table}"%for update'
            `);
            return row.count;
        }, WAIT)
        .toBe(count);
}

export function behindBaseLock<Result>(
    database: Connection["db"],
    heldId: string,
    start: () => Array<Promise<Result>>,
    whileBlocked?: (bases: BaseRepository, repositories: Repositories) => Promise<unknown> | void
): Promise<Array<Result>> {
    return behindRowLock(
        database,
        "bases",
        async ({ bases }) => expect(await bases.findByIdForUpdate(heldId)).not.toBeNull(),
        start,
        whileBlocked && (async (repositories) => whileBlocked(repositories.bases, repositories))
    );
}

export function behindAllianceLock<Result>(
    database: Connection["db"],
    heldId: string,
    start: () => Array<Promise<Result>>
): Promise<Array<Result>> {
    return behindRowLock(
        database,
        "alliances",
        async ({ alliances }) => expect(await alliances.lockById(heldId)).toBe(true),
        start
    );
}

/**
 * Holds the alliance's row until each of `starts` waits for it, one after the other, so that they
 * get it in that order. Returns their results, also in that order.
 */
export function inAllianceLockOrder<Result>(
    database: Connection["db"],
    heldId: string,
    starts: ReadonlyArray<() => PromiseLike<Result>>
): Promise<Array<Result>> {
    return inRowLockOrder(
        database,
        "alliances",
        async ({ alliances }) => expect(await alliances.lockById(heldId)).toBe(true),
        starts
    );
}

/** The same with a base's row. */
export function inBaseLockOrder<Result>(
    database: Connection["db"],
    heldId: string,
    starts: ReadonlyArray<() => PromiseLike<Result>>
): Promise<Array<Result>> {
    return inRowLockOrder(
        database,
        "bases",
        async ({ bases }) => expect(await bases.findByIdForUpdate(heldId)).not.toBeNull(),
        starts
    );
}

async function inRowLockOrder<Result>(
    database: Connection["db"],
    table: LockTable,
    hold: (repositories: Repositories) => Promise<void>,
    starts: ReadonlyArray<() => PromiseLike<Result>>
): Promise<Array<Result>> {
    const started: Array<Promise<Result>> = [];
    try {
        await new PgUnitOfWork(database).run(async (repositories) => {
            await hold(repositories);
            for (const start of starts) {
                started.push((async () => start())());
                await expectRowLockWaiters(database, table, started.length);
            }
        });
    } finally {
        await Promise.allSettled(started);
    }
    return Promise.all(started);
}

async function behindRowLock<Result>(
    database: Connection["db"],
    table: LockTable,
    hold: (repositories: Repositories) => Promise<void>,
    start: () => Array<Promise<Result>>,
    whileBlocked?: (repositories: Repositories) => Promise<unknown>
): Promise<Array<Result>> {
    const transactions = new PgUnitOfWork(database);
    let requests: Array<Promise<Result>> = [];
    let finished: Promise<unknown> | undefined;
    try {
        await transactions.run(async (repositories) => {
            await hold(repositories);
            requests = start();
            finished = Promise.allSettled(requests);
            await expectRowLockWaiters(database, table, requests.length);
            await whileBlocked?.(repositories);
        });
    } finally {
        await finished;
    }
    return Promise.all(requests);
}
