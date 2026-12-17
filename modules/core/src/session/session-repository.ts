import type { Session, SessionRevokeReason } from "./session.js";

/** Which sessions of an account to revoke, and why. */
export type SessionRevocation = {
    accountId: string;
    /** "all" is every session of the account that isn't revoked yet. */
    sessionIds: ReadonlyArray<string> | "all";
    reason: SessionRevokeReason;
};

/** A session as a refresh sees it: with the hash of its current refresh token. */
export type RefreshableSession = { session: Session; refreshTokenHash: string };

/** A new refresh token in place of the one a session had, which is kept as spent. */
export type RefreshTokenRotation = {
    sessionId: string;
    refreshTokenHash: string;
    refreshedAt: Date;
    /** The token it replaces, and when that one was issued. */
    spent: { hash: string; issuedAt: Date };
};

export type SessionRepository = {
    /** Saves a new session with the hash of its first refresh token. */
    create(session: Session, refreshTokenHash: string): Promise<void>;
    /** The session, or null. Takes no lock: this is the check of every request. */
    findById(id: string): Promise<Session | null>;
    /** The account's sessions that aren't revoked, expired or not, newest first. */
    listUnrevoked(accountId: string): Promise<ReadonlyArray<Session>>;
    /**
     * The session with the hash of its refresh token, locked until the unit of work ends so that
     * refreshes, revocations and new sessions of the account wait for it; null when it doesn't
     * exist.
     */
    lockForRefresh(id: string): Promise<RefreshableSession | null>;
    /** Whether the session had a refresh token with this hash, issued after `issuedAfter`. */
    hasSpent(sessionId: string, hash: string, issuedAfter: Date): Promise<boolean>;
    /** Gives a session locked by `lockForRefresh` its new refresh token. */
    rotate(rotation: RefreshTokenRotation): Promise<void>;
    /**
     * Revokes the account's sessions named by `revocation` that aren't revoked yet, at `at`,
     * and returns their ids. A revoked session keeps its first reason.
     */
    revoke(revocation: SessionRevocation, at: Date): Promise<ReadonlyArray<string>>;
    /**
     * Deletes at most `limit` sessions last refreshed before `refreshedBefore`, revoked or not,
     * with their spent tokens. Passes over those another unit of work holds. Returns how many.
     */
    pruneExpired(refreshedBefore: Date, limit: number): Promise<number>;
    /** Deletes at most `limit` spent tokens issued before `issuedBefore`. Returns how many. */
    pruneSpent(issuedBefore: Date, limit: number): Promise<number>;
};
