import type { Session } from "./session.js";

export type SessionRepository = {
    /** Saves a new session with the hash of its first refresh token. */
    create(session: Session, refreshTokenHash: string): Promise<void>;
    /** The session, or null. Takes no lock: this is the check of every request. */
    findById(id: string): Promise<Session | null>;
};
