/** Who sent a request: the account, the session of its token, and when that token expires. */
export type VerifiedAccess = { accountId: string; sessionId: string; expiresAt: Date };

/** The account a token this server signed names, and whether its time is up. */
export type SignedAccount = { accountId: string; expired: boolean };

/** Turns an access token into who sent it. */
export type Authenticator = {
    /**
     * Returns null for a token this server didn't sign, or whose session doesn't exist. Throws
     * `ACCESS_TOKEN_EXPIRED` for one that it signed but whose time is up, and `SESSION_REVOKED`
     * for one whose session was revoked.
     */
    verify(accessToken: string): Promise<VerifiedAccess | null>;
    /**
     * The account a token this server signed names, also once its time is up, and whether it is;
     * null for any other token. It checks the signature only and reads nothing, so it costs no
     * database work, and a token whose session was revoked or doesn't exist still names its
     * account here.
     */
    signedAccountOf(accessToken: string): SignedAccount | null;
};
