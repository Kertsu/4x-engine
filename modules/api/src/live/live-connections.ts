import { LiveCloseCodes } from "./live-close-codes.js";
import type { LiveConnection } from "./live-connection.js";

/** Unanswered pings in a row after which a socket is dropped. */
const ALLOWED_MISSED_PINGS = 2;

/** How long sockets get to close when the server stops, before they are ended. */
const CLOSE_GRACE_MS = 1000;

export type LiveConnectionLimits = {
    /** Sockets one session may hold on this server; a further one closes the oldest. */
    connectionsPerSession: number;
    /** How often every socket is pinged. */
    pingIntervalMs: number;
};

/**
 * The live sockets of this server. It keeps each session to its limit, pings every socket and
 * drops those that stop answering, and closes them all when the server stops taking players.
 */
export class LiveConnections {
    private readonly bySession = new Map<string, Array<LiveConnection>>();
    private readonly all = new Set<LiveConnection>();
    private readonly pingTimer: NodeJS.Timeout;
    private stopping = false;

    constructor(private readonly limits: LiveConnectionLimits) {
        this.pingTimer = setInterval(() => {
            for (const connection of this.all) {
                connection.ping(ALLOWED_MISSED_PINGS);
            }
        }, limits.pingIntervalMs).unref();
    }

    /**
     * Adds a new socket, and closes the oldest of its session's when there are more than the
     * limit. After `closeAll`, closes and ends the new one instead, as that does.
     */
    add(connection: LiveConnection): void {
        if (this.stopping) {
            void this.end([connection]);
            return;
        }

        const ofSession = this.bySession.get(connection.sessionId) ?? [];
        ofSession.push(connection);
        this.bySession.set(connection.sessionId, ofSession);
        this.all.add(connection);
        connection.onClose(() => this.remove(connection));

        while (ofSession.length > this.limits.connectionsPerSession) {
            ofSession.shift()?.close(LiveCloseCodes.REPLACED, "replaced");
        }
    }

    /** Sends every socket `resync`, within the limit of each (see LiveConnection.resync). */
    resyncAll(): void {
        for (const connection of this.all) {
            connection.resync();
        }
    }

    /** The sessions that hold sockets here. */
    sessionIds(): Array<string> {
        return [...this.bySession.keys()];
    }

    /** Closes every socket of the session. */
    closeSession(sessionId: string, code: number, reason: string): void {
        for (const connection of this.bySession.get(sessionId) ?? []) {
            connection.close(code, reason);
        }
    }

    /**
     * Closes every socket with "server restarting", and those still open after a second at once,
     * so none holds up the shutdown. Sockets that open later are closed and ended the same way.
     * May be called again, to wait for those still open.
     */
    async closeAll(): Promise<void> {
        this.stopping = true;
        clearInterval(this.pingTimer);
        await this.end([...this.all]);
    }

    /**
     * Closes the sockets with "server restarting", and ends those still open a second later, so
     * that a client that never answers the close holds up nothing.
     */
    private async end(open: ReadonlyArray<LiveConnection>): Promise<void> {
        const closed = open.map(
            (connection) => new Promise<void>((resolve) => connection.onClose(resolve))
        );
        for (const connection of open) {
            connection.close(LiveCloseCodes.SERVER_RESTARTING, "server restarting");
        }

        let grace: NodeJS.Timeout | undefined;
        const graceOver = new Promise<void>((resolve) => {
            grace = setTimeout(resolve, CLOSE_GRACE_MS);
        });
        await Promise.race([Promise.all(closed), graceOver]);
        clearTimeout(grace);
        for (const connection of open) {
            if (!connection.isClosed) {
                connection.terminate();
            }
        }
    }

    private remove(connection: LiveConnection): void {
        this.all.delete(connection);
        const ofSession = this.bySession.get(connection.sessionId) ?? [];
        const index = ofSession.indexOf(connection);
        if (index >= 0) {
            ofSession.splice(index, 1);
        }
        if (ofSession.length === 0) {
            this.bySession.delete(connection.sessionId);
        }
    }
}
