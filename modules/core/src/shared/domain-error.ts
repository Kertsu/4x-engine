import { mapValues } from "es-toolkit";

/**
 * What kind of failure an error is, independent of transport. The API maps each kind to an HTTP
 * status in one place; a WebSocket layer can map the same kinds to its own codes.
 */
export type ErrorKind =
    | "invalid"
    | "unauthorized"
    | "forbidden"
    | "not_found"
    | "conflict"
    | "rate_limited"
    /** The app is too old for the server: the player has to update it first. */
    | "update_required"
    /** The route speaks another protocol, and the request has to ask for an upgrade to it. */
    | "upgrade_required"
    | "unavailable"
    | "internal";

export class DomainError extends Error {
    constructor(
        readonly code: string,
        readonly kind: ErrorKind,
        message: string = code,
        /** What a client needs besides the code, such as why a session ended. Sent as it is. */
        readonly details: Readonly<Record<string, unknown>> = {}
    ) {
        super(message);
        this.name = "DomainError";
    }
}

/**
 * Declares a group of error codes next to the feature that raises them, so no central list grows
 * with every feature. Each code becomes a factory: `BaseErrors.QUEUE_BUSY()`.
 */
export function defineErrors<const T extends Record<string, ErrorKind>>(kinds: T) {
    return mapValues(
        kinds,
        (kind, code) => (message?: string) => new DomainError(String(code), kind, message)
    );
}

/** Codes any feature may raise. Feature-specific codes live with their feature. */
export const CommonErrors = defineErrors({
    UNAUTHORIZED: "unauthorized",
    NOT_FOUND: "not_found",
    CONFLICT: "conflict",
    SERVER_STOPPING: "unavailable",
    /** The server listens, but doesn't take requests yet: its pack isn't the active one yet. */
    SERVER_STARTING: "unavailable",
    /** The server's clock is too far from the database's: what it saved would have a wrong time. */
    CLOCK_WRONG: "unavailable",
});
