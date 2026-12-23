/** How sessions and their tokens work; bootstrap reads them from the environment. */
export type AuthSettings = {
    /**
     * Signs access tokens and live tickets. A new one ends every access token, but no refresh
     * token and no live ticket.
     */
    secret: string;
    /** How long an access token works; default DEFAULT_ACCESS_TOKEN_TTL_SECONDS. */
    accessTokenTtlSeconds?: number;
    /** How long a session lasts after its last refresh; default DEFAULT_REFRESH_TOKEN_TTL_DAYS. */
    refreshTokenTtlDays?: number;
    /**
     * How many sessions an account may have at once; default 1. A new one revokes the oldest
     * past it.
     */
    maxSessionsPerAccount?: number;
    /**
     * How many whole days a deletion of an account waits before maintenance carries it out, so
     * its player can take it back; 0 for none. Default DEFAULT_ACCOUNT_DELETION_GRACE_DAYS.
     */
    accountDeletionGraceDays?: number;
    /** Lets anyone create an account without signing in, for development and tests; default off. */
    devAuth?: boolean;
};

/** Fifteen minutes. */
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 900;

export const DEFAULT_REFRESH_TOKEN_TTL_DAYS = 60;

/** One device at a time: a sign-in elsewhere signs this one out. */
export const DEFAULT_MAX_SESSIONS_PER_ACCOUNT = 1;
