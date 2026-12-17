import type { Session, SessionRevokeReason } from "./session.js";

/** Which sessions of an account to revoke, and why. */
export type SessionRevocation = {
    accountId: string;
    /** "all" is every session of the account that isn't revoked yet. */
    sessionIds: ReadonlyArray<string> | "all";
    reason: SessionRevokeReason;
};

export type SessionRepository = {
    /** Saves a new session with the hash of its first refresh token. */
    create(session: Session, refreshTokenHash: string): Promise<void>;
    /** The session, or null. Takes no lock: this is the check of every request. */
    findById(id: string): Promise<Session | null>;
    /**
     * Revokes the account's sessions named by `revocation` that aren't revoked yet, at `at`,
     * and returns their ids. A revoked session keeps its first reason.
     */
    revoke(revocation: SessionRevocation, at: Date): Promise<ReadonlyArray<string>>;
};
