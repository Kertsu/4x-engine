import {
    SessionErrors,
    SessionRevoked,
    type Authenticator,
    type Clock,
    type SignedAccount,
    type UnitOfWork,
    type VerifiedAccess,
} from "@4x-engine/core";

import type { AccessTokens } from "./access-token.js";

/**
 * Checks the access token of every request, and reads its session: the one place that does.
 * The read takes no work lock, so a request isn't held up by maintenance that runs alone before
 * it gets to its own work.
 */
export class SessionAuthenticator implements Authenticator {
    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly tokens: AccessTokens
    ) {}

    /**
     * Throws `ACCESS_TOKEN_EXPIRED` for a token this server signed whose time is up, without
     * reading the session, and `SESSION_REVOKED` when its session was revoked. Returns null for
     * any other token that isn't good, and throws `SERVER_BUSY` when the session can't be read.
     */
    async verify(accessToken: string): Promise<VerifiedAccess | null> {
        const claims = this.tokens.read(accessToken);
        if (!claims) {
            return null;
        }
        if (this.clock.now() >= claims.expiresAt) {
            throw SessionErrors.ACCESS_TOKEN_EXPIRED("refresh the session for a new access token");
        }

        const session = await this.unitOfWork.runWithoutWorkLock(({ sessions }) =>
            sessions.findById(claims.sessionId)
        );

        if (session?.accountId !== claims.accountId) {
            return null;
        }
        if (session.revokeReason) {
            throw new SessionRevoked(session.revokeReason);
        }

        return claims;
    }

    signedAccountOf(accessToken: string): SignedAccount | null {
        const claims = this.tokens.read(accessToken);

        return (
            claims && {
                accountId: claims.accountId,
                expired: this.clock.now() >= claims.expiresAt,
            }
        );
    }
}
