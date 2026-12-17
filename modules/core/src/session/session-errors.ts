import { DomainError, defineErrors } from "../shared/domain-error.js";
import type { SessionRevokeReason } from "./session.js";

/**
 * Codes of the session checks. Each tells a client what to do next: ACCESS_TOKEN_EXPIRED means
 * refresh; the others mean sign in again.
 */
export const SessionErrors = defineErrors({
    ACCESS_TOKEN_EXPIRED: "unauthorized",
    /** Not a refresh token this server issued, or one that would have expired by now. */
    INVALID_REFRESH_TOKEN: "unauthorized",
    /** The session wasn't refreshed for a refresh token lifetime. */
    SESSION_EXPIRED: "unauthorized",
});

/**
 * `SESSION_REVOKED`: the session was ended before its time, and `reason` says why. After
 * `signed-in-elsewhere` a client must not sign in again on its own, or two devices would take the
 * account from each other forever.
 */
export class SessionRevoked extends DomainError {
    constructor(readonly reason: SessionRevokeReason) {
        super("SESSION_REVOKED", "unauthorized", `the session was ended: ${reason}`, { reason });
    }
}
