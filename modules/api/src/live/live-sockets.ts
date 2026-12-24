import type { LiveService } from "@4x-engine/application";

import { LiveAlliances } from "./live-alliances.js";
import { LiveConnections } from "./live-connections.js";
import type { LiveOptions } from "./live-routes.js";
import { LiveSessionEnds } from "./live-session-ends.js";

/**
 * The live sockets of this server, with what follows their sessions and alliances, from when it
 * takes players until it stops taking them. Closing is for good: a server that takes players again
 * makes a new one, so nothing of the time before reaches the sockets it opens then.
 */
export class LiveSockets {
    readonly connections: LiveConnections;
    readonly sessionEnds: LiveSessionEnds;
    readonly alliances: LiveAlliances;
    private readonly stopListening: () => void;

    constructor(
        live: LiveService,
        options: LiveOptions,
        onProblem: (problem: string, error?: unknown) => void
    ) {
        this.connections = new LiveConnections(options);
        this.sessionEnds = new LiveSessionEnds(
            options.relay,
            this.connections,
            (sessionIds) => live.endedSessions(sessionIds),
            options.endedSessions,
            onProblem,
            options.sessionCheckRetryMs
        );
        this.alliances = new LiveAlliances(options.relay, live, options.reads, onProblem);
        this.stopListening = options.relay.onMissed(() => {
            this.connections.resyncAll();
            // Both read as background work. The sessions come first, so that an ended one's sockets
            // leave their alliance's feed before it is read again.
            this.sessionEnds.missed();
            this.alliances.missed();
        });
    }

    /**
     * Closes every socket, and any that opens later, and tells the reads to stop. Resolves once the
     * sockets have closed. May be called again, to wait.
     */
    async close(): Promise<void> {
        this.stopListening();
        void this.readsEnded();
        await this.connections.closeAll();
    }

    /** Starts no more reads, and resolves once those in progress have ended. */
    async readsEnded(): Promise<void> {
        await Promise.all([this.sessionEnds.stop(), this.alliances.stop()]);
    }
}
