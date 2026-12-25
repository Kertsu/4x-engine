import { MS_PER_SECOND, ServerBusy, type BusyReason } from "@4x-engine/core";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient, QueryConfig, QueryResult } from "pg";

import type { Executor } from "../config/database.js";
import { limitReached } from "../error/postgres-errors.js";
import type { OpenTransaction, TransactionLimits } from "./pg-transaction.js";

/**
 * How long before a limit that would end the transaction the work in it is over, so that its
 * failure can still be noted there, unless a quarter of the limit is less.
 */
const LONGEST_NOTE_MS = 2 * MS_PER_SECOND;

/**
 * The work of a unit that notes its own failure (see NotingUnitOfWork), in the transaction that
 * stays open for the note. Its queries go through `executor`; the note's don't.
 *
 * Postgres ends a transaction that runs or sits idle for too long together with its locks, and then
 * others can begin the same work before the failure is noted. So once `keepLocks` has set the
 * savepoint, the work has limits of its own, a little shorter than those:
 *
 * - each query starts only while there is time left, and gets little more than that (`graceMs`).
 *   Only one that starts so late that the ordinary limit of a query is longer costs a round trip
 *   more, to set it;
 * - while no query runs, a timer waits for the end of the time, or of an idle moment.
 *
 * When one is reached, `run` throws `SERVER_BUSY` with the reason Postgres would have given.
 * The work itself can't be stopped, but no query of it runs any more.
 */
export class NotedTry {
    readonly executor: Executor;
    private readonly client: PoolClient;
    /** When the work has to be over, by `performance.now()`. */
    private readonly endsAt: number;
    private readonly idleMs: number;
    /** How much later than `endsAt` a query may end, so that few need a limit of their own. */
    private readonly graceMs: number;
    /** The limit of a query as it is set now, and whether that is one of the work's own. */
    private queryMs: number;
    private isShortened = false;

    private isSet = false;
    private isOver = false;
    /** The queries in progress or waiting for their turn, and the end of the last of them. */
    private pending = 0;
    private last: Promise<unknown> = Promise.resolve();
    private idle: NodeJS.Timeout | undefined;
    /** Rejects when a limit is reached (see reached). */
    private readonly limit: Promise<never>;
    private rejectLimit: (error: ServerBusy) => void = () => {};

    constructor({ client, startedAt }: OpenTransaction, limits: TransactionLimits) {
        this.limit = new Promise((_resolve, reject) => {
            this.rejectLimit = reject;
        });
        const noteMs = noteShareOf(limits.transactionMs);
        this.client = client;
        this.endsAt = startedAt + limits.transactionMs - noteMs;
        this.graceMs = noteMs / 2;
        this.idleMs = limits.idleTransactionMs - noteShareOf(limits.idleTransactionMs);
        this.queryMs = limits.queryMs;
        const query = (config: QueryConfig, values?: Array<unknown>) =>
            this.inTurn(() => this.query(config, values));
        this.executor = drizzle(
            new Proxy(client, {
                get: (target, name) => (name === "query" ? query : Reflect.get(target, name)),
            })
        );
    }

    /** Runs the work. Once this has ended, no query of it starts any more. */
    async run<T>(work: () => Promise<T>): Promise<T> {
        try {
            return await Promise.race([work(), this.limit]);
        } finally {
            this.isOver = true;
            clearTimeout(this.idle);
        }
    }

    /** Sets the savepoint, and with it the limits. */
    keepLocks(): Promise<void> {
        return this.inTurn(async () => {
            this.isSet = true;
            const shorter = this.shorterLimit(this.leftMs());
            await this.client.query(["savepoint work", ...shorter].join("; "));
        });
    }

    /**
     * Undoes what the work did since `keepLocks`, its limits too, and keeps the locks it had by
     * then, also when a failed query stopped the transaction. Returns false when `keepLocks` wasn't
     * called, or the transaction is gone.
     */
    async goBack(): Promise<boolean> {
        if (!this.isSet) {
            return false;
        }
        try {
            // In its turn: after a query that is still in progress.
            await this.inTurn(() => this.client.query("rollback to savepoint work"));

            return true;
        } catch {
            return false;
        }
    }

    private async query(config: QueryConfig, values?: Array<unknown>): Promise<QueryResult> {
        if (this.isOver) {
            throw new Error("a query of work that is over");
        }
        if (this.isSet) {
            const leftMs = this.leftMs();
            if (leftMs <= 0) {
                throw this.reached("transaction_limit", null);
            }
            for (const shorter of this.shorterLimit(leftMs)) {
                await this.client.query(shorter);
            }
        }

        try {
            return await this.client.query(config, values);
        } catch (error) {
            throw this.isShortened && limitReached(error) === "query_limit"
                ? this.reached("transaction_limit", error)
                : error;
        }
    }

    private leftMs(): number {
        return this.endsAt - performance.now();
    }

    /** What sets a query's limit to the time that is left, when the limit set now is too long. */
    private shorterLimit(leftMs: number): Array<string> {
        if (this.queryMs <= leftMs + this.graceMs) {
            return [];
        }
        // 0 would mean no limit at all.
        this.queryMs = Math.max(1, Math.ceil(leftMs));
        this.isShortened = true;
        return [`set local statement_timeout = ${this.queryMs}`];
    }

    /** Starts `query` once the one before it has ended, and watches the time between two. */
    private async inTurn<T>(query: () => Promise<T>): Promise<T> {
        clearTimeout(this.idle);
        this.pending += 1;
        const result = this.last.then(query);
        this.last = result.catch(() => {});
        try {
            return await result;
        } finally {
            this.pending -= 1;
            if (this.pending === 0 && this.isSet && !this.isOver) {
                this.watchIdleMoment();
            }
        }
    }

    private watchIdleMoment(): void {
        const leftMs = this.leftMs();
        const reason = leftMs < this.idleMs ? "transaction_limit" : "idle_transaction_limit";
        this.idle = setTimeout(
            () => this.reached(reason, null),
            Math.max(0, Math.min(leftMs, this.idleMs))
        );
    }

    /** Ends the work, whatever it makes of the error of its query. */
    private reached(reason: BusyReason, cause: unknown): ServerBusy {
        const error = new ServerBusy(reason, cause);
        this.rejectLimit(error);
        return error;
    }
}

function noteShareOf(limitMs: number): number {
    return Math.min(limitMs / 4, LONGEST_NOTE_MS);
}
