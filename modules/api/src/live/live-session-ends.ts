import { sessionsTopic, SESSIONS_ENDED, type EndedSession } from "@4x-engine/application";
import { MS_PER_SECOND, type LiveEnvelope, type LiveRelay } from "@4x-engine/core";
import { z } from "zod";

import { LiveCloseCodes } from "./live-close-codes.js";
import type { LiveConnection } from "./live-connection.js";
import type { LiveConnections } from "./live-connections.js";

/** The longest close reason a socket allows is 123 bytes; a session's reason is far shorter. */
const MAX_REASON_LENGTH = 64;

const SessionsEnded = z.object({
    sessionIds: z.array(z.string()),
    reason: z.string().min(1).max(MAX_REASON_LENGTH),
});

/** How long the first new check waits after one failed, unless configured. */
const DEFAULT_CHECK_RETRY_MS = MS_PER_SECOND;

/** The longest wait between two checks that fail. */
const MAX_CHECK_RETRY_MS = 30 * MS_PER_SECOND;

/** Reads which of the sessions have ended, and why. */
export type ReadEndedSessions = (sessionIds: ReadonlyArray<string>) => Promise<Array<EndedSession>>;

/**
 * Closes the sockets of sessions that end (see docs/live-updates.md). A socket follows its
 * account's sessions topic, and closes when a message there names its session. It reads its
 * session again once it follows, so a session that ended while it connected doesn't keep it open.
 * Each time the relay may have missed messages, one read of every session with a socket here
 * closes those that ended meanwhile. A read that fails is tried again, waiting longer each time,
 * until one works or the server stops.
 */
export class LiveSessionEnds {
    /** The checks in progress, with the waits between them, if they run. */
    private checking: Promise<void> | null = null;
    /** Whether messages were missed since the last check started that worked. */
    private owed = false;
    /** Ends the wait before the next check, if one waits. */
    private endWait: (() => void) | null = null;
    private stopped = false;

    constructor(
        private readonly relay: LiveRelay,
        private readonly connections: LiveConnections,
        /** For a socket that connects: the request's own read. */
        private readonly readNow: ReadEndedSessions,
        /** For the check after missed messages: background work, one at a time. */
        private readonly readInBackground: ReadEndedSessions,
        private readonly onProblem: (problem: string, error: unknown) => void,
        /** How long the first new check waits after one failed; each next one twice as long. */
        private readonly retryMs = DEFAULT_CHECK_RETRY_MS
    ) {}

    /**
     * Closes the socket when its session ends: from now on when a message says so, and at once
     * when it has ended already. Throws what the read throws.
     */
    async follow(connection: LiveConnection, accountId: string): Promise<void> {
        connection.onClose(
            this.relay.subscribe(sessionsTopic(accountId), (envelope) =>
                this.receive(connection, envelope)
            )
        );

        // After it follows the topic: a session that ends later is in a message it gets.
        const [ended] = await this.readNow([connection.sessionId]);
        if (ended) {
            connection.close(LiveCloseCodes.SESSION_ENDED, ended.reason);
        }
    }

    /**
     * Checks the sessions of every socket here, in one read, and closes those that ended: a
     * message that said so may be among those missed. One check at a time. Misses while one runs
     * make one more after it; misses while a failed one waits to be tried again join that try.
     */
    missed(): void {
        if (this.stopped) {
            return;
        }

        this.owed = true;
        this.checking ??= this.checkUntilDone().finally(() => {
            this.checking = null;
            // Owed only if a miss came after the last check and the server goes on.
            if (this.owed && !this.stopped) {
                this.missed();
            }
        });
    }

    /**
     * Starts no more checks, ends a wait for one, and resolves once the one in progress ended,
     * which isn't tried again when it fails. That may take as long as the background work it
     * waits behind. May be called again, to wait.
     */
    async stop(): Promise<void> {
        this.stopped = true;
        this.endWait?.();
        while (this.checking) {
            await this.checking;
        }
    }

    private receive(connection: LiveConnection, envelope: LiveEnvelope): void {
        const parsed = envelope.type === SESSIONS_ENDED && SessionsEnded.safeParse(envelope.data);
        if (!parsed || !parsed.success) {
            this.onProblem("a message of ended sessions that isn't one arrived", undefined);
            return;
        }
        if (parsed.data.sessionIds.includes(connection.sessionId)) {
            connection.close(LiveCloseCodes.SESSION_ENDED, parsed.data.reason);
        }
    }

    /**
     * Checks until no miss is owed, waiting longer after each check that fails, until the server
     * stops. Each check reads the sockets that are open when it starts.
     */
    private async checkUntilDone(): Promise<void> {
        let failures = 0;
        while (this.owed && !this.stopped) {
            this.owed = false;
            try {
                await this.checkAll();
                failures = 0;
            } catch (error) {
                if (this.stopped) {
                    this.onProblem("couldn't check the sessions of the live sockets", error);
                    return;
                }

                this.owed = true;
                const longest = Math.min(MAX_CHECK_RETRY_MS, this.retryMs * 2 ** failures);
                failures += 1;
                // Between half and all of it, so that servers that failed together part.
                const waitMs = Math.round(longest / 2 + Math.random() * (longest / 2));
                this.onProblem(
                    `couldn't check the sessions of the live sockets; tries again in ${waitMs} ms`,
                    error
                );
                await this.wait(waitMs);
            }
        }
    }

    /** Resolves after `milliseconds`, or at once when the server stops. */
    private wait(milliseconds: number): Promise<void> {
        return new Promise((resolve) => {
            const timer = setTimeout(() => this.endWait?.(), milliseconds).unref();
            this.endWait = () => {
                clearTimeout(timer);
                this.endWait = null;
                resolve();
            };
        });
    }

    /** Closes the sockets here whose session has ended. Throws what the read throws. */
    private async checkAll(): Promise<void> {
        const sessionIds = this.connections.sessionIds();
        if (sessionIds.length === 0) {
            return;
        }

        for (const { sessionId, reason } of await this.readInBackground(sessionIds)) {
            this.connections.closeSession(sessionId, LiveCloseCodes.SESSION_ENDED, reason);
        }
    }
}
