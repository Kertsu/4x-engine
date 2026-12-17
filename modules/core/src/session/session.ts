import { MS_PER_DAY, addMilliseconds } from "../shared/time.js";

/** Why a session was ended before its time. A client tells its player by it (see accounts.md). */
export type SessionRevokeReason =
    | "logout"
    | "sign-out-everywhere"
    | "signed-in-elsewhere"
    | "session-cap"
    | "refresh-reuse";

/**
 * One signed-in device of an account. Its access tokens name it, so revoking it ends them at
 * once. It lasts as long as it is refreshed: it expires a refresh token lifetime after
 * `lastRefreshedAt`. A revoked session never becomes live again.
 */
export type Session = {
    id: string;
    accountId: string;
    createdAt: Date;
    /** When its refresh token was last replaced, or when it started. */
    lastRefreshedAt: Date;
    revokedAt: Date | null;
    /** Set together with `revokedAt`. */
    revokeReason: SessionRevokeReason | null;
    /** What the client called the device, for the player and support; null without one. */
    deviceLabel: string | null;
};

/** When the session expires unless it is refreshed before. */
export function sessionExpiresAt(session: Session, refreshTokenTtlDays: number): Date {
    return addMilliseconds(session.lastRefreshedAt, refreshTokenTtlDays * MS_PER_DAY);
}

/** Whether the session is neither revoked nor expired at `now`. */
export function isSessionLive(session: Session, now: Date, refreshTokenTtlDays: number): boolean {
    return session.revokedAt === null && now < sessionExpiresAt(session, refreshTokenTtlDays);
}
