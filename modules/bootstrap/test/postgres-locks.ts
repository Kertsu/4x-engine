import type { ColonyRepository, Repositories } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import { expect } from "vitest";

type LockTable = "alliances" | "colonies";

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
        })
        .toBe(count);
}

export function behindColonyLock<Result>(
    database: Connection["db"],
    heldId: string,
    start: () => Array<Promise<Result>>,
    whileBlocked?: (
        colonies: ColonyRepository,
        repositories: Repositories
    ) => Promise<unknown> | void
): Promise<Array<Result>> {
    return behindRowLock(
        database,
        "colonies",
        async ({ colonies }) => expect(await colonies.findByIdForUpdate(heldId)).not.toBeNull(),
        start,
        whileBlocked && (async (repositories) => whileBlocked(repositories.colonies, repositories))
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
