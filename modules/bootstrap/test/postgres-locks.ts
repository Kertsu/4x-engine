import type { ColonyRepository } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import { expect } from "vitest";

export async function expectColonyLockWaiters(database: Connection["db"], count: number) {
    await expect
        .poll(async () => {
            const {
                rows: [row],
            } = await database.execute<{ count: number }>(`
                select count(*)::int as count from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
                and query like '%from "colonies"%for update'
            `);
            return row.count;
        })
        .toBe(count);
}

export async function behindColonyLock<Result>(
    database: Connection["db"],
    heldId: string,
    start: () => Promise<Result>[],
    whileBlocked?: (colonies: ColonyRepository) => Promise<unknown> | void
): Promise<Result[]> {
    const transactions = new PgUnitOfWork(database);
    let requests: Promise<Result>[] = [];
    let finished: Promise<unknown> | undefined;
    try {
        await transactions.run(async ({ colonies }) => {
            expect(await colonies.findByIdForUpdate(heldId)).not.toBeNull();
            requests = start();
            finished = Promise.allSettled(requests);
            await expectColonyLockWaiters(database, requests.length);
            await whileBlocked?.(colonies);
        });
    } finally {
        await finished;
    }
    return Promise.all(requests);
}
