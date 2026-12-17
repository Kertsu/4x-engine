/** How sessions and their tokens work; bootstrap reads them from the environment. */
export type AuthSettings = {
    /** Signs access tokens. A new one ends every access token, but no refresh token. */
    secret: string;
    /** How long an access token works; default DEFAULT_ACCESS_TOKEN_TTL_SECONDS. */
    accessTokenTtlSeconds?: number;
    /** How long a session lasts after its last refresh; default DEFAULT_REFRESH_TOKEN_TTL_DAYS. */
    refreshTokenTtlDays?: number;
};

/** Fifteen minutes. */
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 900;

export const DEFAULT_REFRESH_TOKEN_TTL_DAYS = 60;
