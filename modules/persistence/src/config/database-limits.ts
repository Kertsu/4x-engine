import { MS_PER_SECOND } from "@4x-engine/core";

/** How long work may wait or run before it is stopped. Migrations have none of these limits. */
export type DatabaseLimits = {
    /** Waiting for a connection from the pool, or for a new one to open. */
    connectionMs: number;
    /** One query. In maintenance and freezing event rankings it may take the whole transaction. */
    queryMs: number;
    /** Waiting for one lock. */
    lockMs: number;
    transactionMs: number;
    /** A transaction of maintenance or of freezing event rankings. */
    longTransactionMs: number;
    /** A transaction that is open but has no query running. */
    idleTransactionMs: number;
};

export const DEFAULT_POOL_SIZE = 10;

export const DEFAULT_DATABASE_LIMITS: DatabaseLimits = {
    connectionMs: 5 * MS_PER_SECOND,
    queryMs: 10 * MS_PER_SECOND,
    lockMs: 5 * MS_PER_SECOND,
    transactionMs: 30 * MS_PER_SECOND,
    longTransactionMs: 300 * MS_PER_SECOND,
    idleTransactionMs: 10 * MS_PER_SECOND,
};
