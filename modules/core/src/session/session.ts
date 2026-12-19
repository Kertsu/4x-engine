import { MS_PER_DAY, addMilliseconds } from "../shared/time.js";

/** Why a session was ended before its time. A client tells its player by it (see accounts.md). */
export type SessionRevokeReason =
    | "logout"
    | "sign-out-everywhere"
    | "signed-in-elsewhere"
    | "session-cap"
    | "refresh-reuse"
    | "ban"
    | "deletion";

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

/**
 * How long a refresh token may be sent again after its first use, as when the answer to that
 * refresh was lost: as long as no later token was used, a retry gets a new pair instead of ending
 * the session. Counted from the first use; a retry never extends it.
 */
export const REFRESH_RETRY_SECONDS = 30;

/** When the session expires unless it is refreshed before. */
export function sessionExpiresAt(session: Session, refreshTokenTtlDays: number): Date {
    return addMilliseconds(session.lastRefreshedAt, refreshTokenTtlDays * MS_PER_DAY);
}

/** Whether the session is neither revoked nor expired at `now`. */
export function isSessionLive(session: Session, now: Date, refreshTokenTtlDays: number): boolean {
    return session.revokedAt === null && now < sessionExpiresAt(session, refreshTokenTtlDays);
}

/**
 * Which of the account's sessions that aren't revoked, newest first, a new session leaves live
 * under the limit: the newest live ones, `maxSessions - 1` at most. It returns the others, expired
 * ones too. With a limit of 1 that is all of them.
 */
export function sessionsPastCap(
    unrevoked: ReadonlyArray<Session>,
    { now, maxSessions, refreshTokenTtlDays }: SessionLimits
): ReadonlyArray<Session> {
    const live = unrevoked.filter((session) => isSessionLive(session, now, refreshTokenTtlDays));
    const kept = new Set(live.slice(0, maxSessions - 1));

    return unrevoked.filter((session) => !kept.has(session));
}

/** What sessionsPastCap needs to know. */
export type SessionLimits = { now: Date; maxSessions: number; refreshTokenTtlDays: number };

/** Why a new session revokes the ones past the limit: one at a time means "elsewhere". */
export function capReason(maxSessions: number): SessionRevokeReason {
    return maxSessions === 1 ? "signed-in-elsewhere" : "session-cap";
}
