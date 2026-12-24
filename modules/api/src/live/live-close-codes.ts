/**
 * Why the server closed a live socket, and what the client does then (see docs/live-updates.md).
 * A socket that ends without a code (1006 on the client) was dropped: it stopped answering pings,
 * or read its messages too slowly. The client connects again then too, after a pause.
 */
export const LiveCloseCodes = {
    /** The client sent a message; it has nothing to say on this socket. Don't connect again. */
    POLICY_VIOLATION: 1008,
    /**
     * The server stops, its pack is outdated, or its clock is wrong. Connect again, after a short
     * random pause.
     */
    SERVER_RESTARTING: 1012,
    /** The server couldn't read where the topics stand. Connect again after a pause. */
    TRY_AGAIN_LATER: 1013,
    /** A newer socket of the same session took this one's place. Don't connect again. */
    REPLACED: 4000,
    /** The access token the socket was opened with has expired. Refresh, then connect again. */
    EXPIRED: 4001,
    /**
     * Its session has ended; the reason is the one `SESSION_REVOKED` gives (see accounts.md).
     * Don't connect again with it, and after `signed-in-elsewhere` don't sign in again by yourself.
     */
    SESSION_ENDED: 4002,
} as const;
