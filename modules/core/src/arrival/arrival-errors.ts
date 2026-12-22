import { DomainError } from "../shared/domain-error.js";

/**
 * A base can't be read or changed yet: an arrival involving it is overdue and couldn't be
 * processed now, because it fails and waits for its next try, its kind is one this server doesn't
 * know, or the request has processed as many as it may (CATCH_UP_LIMIT). Nothing was saved, so
 * sending the request again is safe; `retryAfterSeconds` says when that is worth it.
 */
export class ArrivalPending extends DomainError {
    /** The base that couldn't be caught up, once known: for background work to leave it out. */
    baseId: string | null = null;
    /** The arrival that couldn't be processed, when it was one: for an operator to look at. */
    arrivalId: string | null = null;

    constructor(
        readonly retryAfterSeconds: number,
        /** What held it up, for the log only: players see none of it. */
        readonly reason = "an overdue arrival is still to be processed",
        /** The error of a failing arrival, if that was it. */
        cause?: unknown
    ) {
        super(
            "ARRIVAL_PENDING",
            "unavailable",
            "an arrival involving this base is still being processed; try again shortly"
        );
        this.cause = cause;
    }
}
