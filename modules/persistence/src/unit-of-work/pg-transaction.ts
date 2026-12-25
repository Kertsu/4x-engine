import type { Duplex } from "node:stream";

import { MS_PER_SECOND, ServerBusy, type BusyReason, type LockWait } from "@4x-engine/core";
import { sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool, PoolClient } from "pg";

import type { Executor } from "../config/database.js";
import { isConnectionLost, isConnectionTimeout, limitReached } from "../error/postgres-errors.js";

/** The limits of one transaction, in milliseconds. */
export type TransactionLimits = {
    queryMs: number;
    lockMs: number;
    transactionMs: number;
    idleTransactionMs: number;
};

/**
 * Postgres answered the commit with a rollback, without an error: a query of the transaction had
 * failed, and the work went on as if it hadn't. Nothing was saved.
 */
export class RolledBackAtCommit extends Error {
    constructor() {
        super("the transaction had failed, so its commit rolled it back");
    }
}

/** How much longer than Postgres we wait, so that normally its precise answer comes first. */
const SILENCE_MARGIN_MS = 5 * MS_PER_SECOND;

/**
 * Runs `work` in a transaction on one connection of `pool`, under `limits`. They are set with the
 * transaction, so the connection goes back to the pool with nothing changed.
 *
 * Used instead of Drizzle's `transaction`, which doesn't listen for a lost connection, so one ends
 * the process, and which throws a failed ROLLBACK's error in place of the one that caused it.
 *
 * Postgres enforces the limits, which fails when it is frozen or the network is gone. So once the
 * transaction has had its time and SILENCE_MARGIN_MS more, the connection is destroyed here. One
 * timer for all of it, because the begin, the commit and the rollback can go unanswered too.
 *
 * Throws `SERVER_BUSY` when a limit is hit, or when there is no connection to the database before
 * the commit is sent. Throws the plain error when the connection is lost during the commit: only
 * the database knows whether that went through. Throws RolledBackAtCommit when the work caught the
 * error of a failed query and returned all the same: Postgres then rolls the commit back.
 */
export async function inTransaction<T>(
    pool: Pool,
    limits: TransactionLimits,
    work: (executor: Executor) => Promise<T>
): Promise<T> {
    const client = await acquire(pool);
    // A limit hit between two queries isn't the answer to either, so it only shows up here.
    let disconnection: Error | undefined;
    const onDisconnect = (error: Error) => (disconnection ??= error);
    client.on("error", onDisconnect);

    let silent = false;
    const silence = setTimeout(() => {
        silent = true;
        destroyConnection(client);
    }, limits.transactionMs + SILENCE_MARGIN_MS);

    const executor = drizzle(client);
    let committing = false;
    let usable = true;
    try {
        await executor.execute(beginWith(limits));
        const result = await work(executor);

        committing = true;
        const { command } = await executor.execute(sql`commit`);
        if (command !== "COMMIT") {
            throw new RolledBackAtCommit();
        }

        return result;
    } catch (error) {
        usable = await rollBack(executor);
        // Told already, to the note of work that failed (see NotingUnitOfWork).
        if (error instanceof ServerBusy) {
            throw error;
        }

        const reason = busyReason(error, { disconnection, committing, silent });
        throw reason ? new ServerBusy(reason, error) : error;
    } finally {
        clearTimeout(silence);
        client.off("error", onDisconnect);
        client.release(!usable);
    }
}

/**
 * A point in the running transaction to go back to: what came before it stays, with its locks, and
 * what came after it is undone, also when a failed query stopped the transaction.
 */
export class Savepoint {
    private isSet = false;

    constructor(private readonly executor: Executor) {}

    async set(): Promise<void> {
        await this.executor.execute(sql`savepoint work`);
        this.isSet = true;
    }

    /** Returns false when it was never set, or the transaction is gone. */
    async goBack(): Promise<boolean> {
        if (!this.isSet) {
            return false;
        }
        try {
            await this.executor.execute(sql`rollback to savepoint work`);

            return true;
        } catch {
            return false;
        }
    }
}

/** Changes how long the running transaction waits for a lock from now on. */
export function setLockLimit(lockMs: number): SQL {
    return sql.raw(`set local lock_timeout = ${lockMs}`);
}

/**
 * Runs `lock` waiting at most `wait.waitMs` for a lock, then sets the transaction's own limit back.
 * Without `wait`, runs it as it is. Once a lock isn't free in time the transaction has failed, so
 * nothing is set back then.
 */
export async function withLockWait<T>(
    executor: Executor,
    wait: LockWait | undefined,
    lock: () => Promise<T>
): Promise<T> {
    if (!wait) {
        return lock();
    }

    const {
        rows: [{ limit }],
    } = await executor.execute<{ limit: string }>(
        sql`select current_setting('lock_timeout') as "limit"`
    );
    // 0 would mean no limit at all.
    const waitMs = Math.max(1, Math.round(wait.waitMs));
    await executor.execute(sql`select set_config('lock_timeout', ${`${waitMs}ms`}, true)`);
    const result = await lock();
    await executor.execute(sql`select set_config('lock_timeout', ${limit}, true)`);

    return result;
}

async function acquire(pool: Pool): Promise<PoolClient> {
    try {
        return await pool.connect();
    } catch (error) {
        if (isConnectionTimeout(error)) {
            throw new ServerBusy("connection_limit", error);
        }
        if (isConnectionLost(error)) {
            throw new ServerBusy("database_unreachable", error);
        }
        throw error;
    }
}

/**
 * Sent as one message, so the limits cost no extra round trip. Postgres starts the transaction's
 * timer once and ignores a changed `transaction_timeout` while it runs. Setting 0 first stops the
 * timer, so ours counts even if the database has a default.
 */
function beginWith({ queryMs, lockMs, transactionMs, idleTransactionMs }: TransactionLimits): SQL {
    return sql.raw(`begin;
        set local transaction_timeout = 0;
        set local transaction_timeout = ${transactionMs};
        set local statement_timeout = ${queryMs};
        set local lock_timeout = ${lockMs};
        set local idle_in_transaction_session_timeout = ${idleTransactionMs}`);
}

/**
 * Fails the query in progress at once, and every later one. `client.end()` would say goodbye first
 * and wait for an answer. pg has no public way to do this; its pool reaches for the stream too.
 */
export function destroyConnection(client: PoolClient) {
    const { connection } = client as PoolClient & { connection: { stream: Duplex } };
    connection.stream.destroy();
}

/** Returns whether it worked. When it didn't, the connection is gone, and its transaction too. */
async function rollBack(executor: Executor): Promise<boolean> {
    try {
        await executor.execute(sql`rollback`);

        return true;
    } catch {
        return false;
    }
}

type TransactionState = {
    disconnection: Error | undefined;
    committing: boolean;
    silent: boolean;
};

function busyReason(
    error: unknown,
    { disconnection, committing, silent }: TransactionState
): BusyReason | null {
    const limit = limitReached(error);
    if (limit || !isConnectionLost(error)) {
        return limit;
    }

    const answered = limitReached(disconnection);
    if (answered || committing) {
        return answered;
    }

    return silent ? "database_silent" : "connection_lost";
}
