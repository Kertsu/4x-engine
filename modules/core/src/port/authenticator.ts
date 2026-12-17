/** Who sent a request: the account, the session of its token, and when that token expires. */
export type VerifiedAccess = { accountId: string; sessionId: string; expiresAt: Date };

/** Turns an access token into who sent it. */
export type Authenticator = {
    /**
     * Returns null for a token this server didn't sign, or whose session doesn't exist. Throws
     * `ACCESS_TOKEN_EXPIRED` for one that it signed but whose time is up, and `SESSION_REVOKED`
     * for one whose session was revoked.
     */
    verify(accessToken: string): Promise<VerifiedAccess | null>;
};
