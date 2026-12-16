import { DomainError } from "./domain-error.js";

/** Which limit stopped the work, or what was wrong with the database. For the log only. */
export type BusyReason =
    | "connection_limit"
    | "query_limit"
    | "lock_limit"
    | "transaction_limit"
    | "idle_transaction_limit"
    | "database_unreachable"
    | "database_silent"
    | "connection_lost";

/**
 * A unit of work stopped by one of the server's limits, or by a database it couldn't reach. It
 * saved nothing, so sending the request again is safe.
 */
export class ServerBusy extends DomainError {
    constructor(
        readonly reason: BusyReason,
        cause: unknown
    ) {
        super("SERVER_BUSY", "unavailable", "the server is busy; try again shortly");
        this.cause = cause;
    }
}
