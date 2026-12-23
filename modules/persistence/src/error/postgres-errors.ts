import type { BusyReason } from "@4x-engine/core";

/** Postgres' SQLSTATE for a unique_violation. */
const UNIQUE_VIOLATION = "23505";

/**
 * The SQLSTATE of each limit. 57014 is also what an operator's pg_cancel_backend gives: the query
 * was stopped and nothing was saved, so it gets the same answer.
 */
const LIMIT_BY_CODE: ReadonlyMap<string, BusyReason> = new Map([
    ["57014", "query_limit"],
    ["55P03", "lock_limit"],
    ["25P04", "transaction_limit"],
    ["25P03", "idle_transaction_limit"],
]);

/** Postgres ended the session (57P01, 57P02) or takes no new one now (57P03, 53300). */
const SESSION_REFUSED_CODES: ReadonlySet<string> = new Set(["57P01", "57P02", "57P03", "53300"]);

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
    "EAI_AGAIN",
    "ECONNREFUSED",
    "ECONNRESET",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ENOTFOUND",
    "EPIPE",
    "ETIMEDOUT",
]);

/** pg gives these errors no code, only a message. */
const LOST_CONNECTION_MESSAGES: ReadonlySet<string> = new Set([
    "Connection terminated unexpectedly",
    "Client has encountered a connection error and is not queryable",
]);

/** pg-pool gives these no code either: every connection stayed in use, or a new one didn't open. */
const CONNECTION_TIMEOUT_MESSAGES: ReadonlySet<string> = new Set([
    "timeout exceeded when trying to connect",
    "Connection terminated due to connection timeout",
]);

/**
 * The constraint of a Postgres unique_violation, possibly wrapped by Drizzle in `cause`: its name,
 * "" when Postgres didn't name it, or null when `error` is not a unique_violation.
 */
export function uniqueViolation(error: unknown): string | null {
    for (const current of withCauses(error)) {
        if (codeOf(current) === UNIQUE_VIOLATION) {
            return "constraint" in current ? String(current.constraint) : "";
        }
    }

    return null;
}

/** The limit Postgres stopped the work for, or null when `error` is something else. */
export function limitReached(error: unknown): BusyReason | null {
    for (const current of withCauses(error)) {
        const limit = LIMIT_BY_CODE.get(codeOf(current) ?? "");
        if (limit) {
            return limit;
        }
    }

    return null;
}

/** Whether the pool gave up waiting for a connection. */
export function isConnectionTimeout(error: unknown): boolean {
    return withCauses(error).some(({ message }) => CONNECTION_TIMEOUT_MESSAGES.has(message));
}

/** Whether `error` means there is no connection to Postgres (any more), not that a query failed. */
export function isConnectionLost(error: unknown): boolean {
    return withCauses(error).some((current) => {
        const code = codeOf(current);

        return code === null
            ? LOST_CONNECTION_MESSAGES.has(current.message)
            : SESSION_REFUSED_CODES.has(code) || NETWORK_ERROR_CODES.has(code);
    });
}

/** `error` and what caused it, outermost first. */
function withCauses(error: unknown): Array<Error> {
    const errors: Array<Error> = [];
    for (let current = error; current instanceof Error; current = current.cause) {
        errors.push(current);
    }

    return errors;
}

function codeOf(error: Error): string | null {
    return "code" in error && typeof error.code === "string" ? error.code : null;
}

/**
 * SQLSTATE classes of failures that pass by themselves: the transaction lost a race (40: a
 * deadlock or a serialisation failure) or the database had no room for it (53: out of memory,
 * disk or connections).
 */
const TEMPORARY_CLASSES: ReadonlySet<string> = new Set(["40", "53"]);

/**
 * Whether `error` is a database problem that passes by itself, so that the same work may succeed
 * later: a limit, a lost or refused connection, a deadlock or a serialisation failure, or a lack of
 * room. A failed constraint, a syntax error or anything thrown by code is not.
 */
export function isTemporaryDatabaseError(error: unknown): boolean {
    return (
        limitReached(error) !== null ||
        isConnectionTimeout(error) ||
        isConnectionLost(error) ||
        withCauses(error).some((current) =>
            TEMPORARY_CLASSES.has(codeOf(current)?.slice(0, 2) ?? "")
        )
    );
}
