import { sessionsTopic, SESSIONS_ENDED, type EndedSession } from "@4x-engine/application";
import type { LiveEnvelope, LiveRelay } from "@4x-engine/core";
import { z } from "zod";

import { LiveCloseCodes } from "./live-close-codes.js";
import type { LiveConnection } from "./live-connection.js";

/** The longest close reason a socket allows is 123 bytes; a session's reason is far shorter. */
const MAX_REASON_LENGTH = 64;

const SessionsEnded = z.object({
    sessionIds: z.array(z.string()),
    reason: z.string().min(1).max(MAX_REASON_LENGTH),
});

/** Reads which of the sessions have ended, and why. */
export type ReadEndedSessions = (sessionIds: ReadonlyArray<string>) => Promise<Array<EndedSession>>;

/**
 * Closes the sockets of sessions that end (see docs/live-updates.md). A socket follows its
 * account's sessions topic, and closes when a message there names its session. It reads its
 * session again once it follows, so a session that ended while it connected doesn't keep it open.
 */
export class LiveSessionEnds {
    constructor(
        private readonly relay: LiveRelay,
        /** For a socket that connects: the request's own read. */
        private readonly readNow: ReadEndedSessions,
        private readonly onProblem: (problem: string, error: unknown) => void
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
}
