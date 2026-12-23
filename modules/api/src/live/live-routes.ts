import { liveTopicsOf } from "@4x-engine/application";
import { LiveErrors, type LiveRelay, type VerifiedAccess } from "@4x-engine/core";
import websocket from "@fastify/websocket";
import type { FastifyRequest } from "fastify";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { bearerTokenOf } from "../security/caller-resolver.js";
import type { RouteContext } from "../shared/route-context.js";
import { LiveAlliances, type LiveAllianceReads } from "./live-alliances.js";
import { LiveCloseCodes } from "./live-close-codes.js";
import { LiveConnection } from "./live-connection.js";
import { LiveConnections, type LiveConnectionLimits } from "./live-connections.js";
import { LiveSessionEnds, type ReadEndedSessions } from "./live-session-ends.js";
import { ASK_FOR_WEBSOCKET, LIVE_PATH } from "./live-upgrades.js";

/** The client has nothing to say on the socket, so the largest message it may send is tiny. */
const MAX_CLIENT_MESSAGE_BYTES = 1024;

const LiveQuery = z.object({ baseId: z.uuid() });

/** The name of a ticket's parameter; Fastify takes it in any case. */
const TICKET = "ticket";

/**
 * Every ticket a request sent, under any spelling of its key and however often. The URL's size
 * caps how many.
 */
function ticketsIn(query: unknown): Array<string> {
    if (typeof query !== "object" || query === null) {
        return [];
    }

    return Object.entries(query)
        .filter(([key]) => key.toLowerCase() === TICKET)
        .flatMap(([, value]: [string, unknown]) => [value].flat())
        .filter((value): value is string => typeof value === "string" && value.length > 0);
}

export type LiveOptions = LiveConnectionLimits & {
    /** Carries live messages between the servers. */
    relay: LiveRelay;
    /**
     * Which sessions have ended, read as background work: after the relay missed messages. Throws
     * `SERVER_STOPPING` instead of starting once the server stops.
     */
    endedSessions: ReadEndedSessions;
    /** How long the first new read of `endedSessions` waits after one failed; default 1 s. */
    sessionCheckRetryMs?: number;
    /**
     * Aborted when the server takes no more requests, for good, though it goes on running: its pack
     * is outdated. Every socket then closes as when the server stops.
     */
    outdated?: AbortSignal;
    /**
     * Where the alliance feed reads rosters and the alliances of bases: services on the server's
     * background unit of work, which holds one connection at a time (see LiveAlliances).
     */
    reads: LiveAllianceReads;
};

/** Who opened a socket, for which base: settled before the upgrade, used after it. */
type Admission = { caller: VerifiedAccess; baseId: string };

/**
 * `POST /live/ticket` and the live socket, `GET /live` (see docs/live-updates.md). The socket is
 * checked before the upgrade, so a refusal is an ordinary HTTP error. Once open it subscribes to
 * its base's topics and follows its alliance (see LiveAlliances), then sends the hello, then what
 * the topics get.
 */
export function registerLiveRoutes({ app, services, callers }: RouteContext, options: LiveOptions) {
    const connections = new LiveConnections(options);
    const onProblem = (problem: string, error?: unknown) => app.log.warn({ err: error }, problem);
    const sessionEnds = new LiveSessionEnds(
        options.relay,
        connections,
        (sessionIds) => services.live.endedSessions(sessionIds),
        options.endedSessions,
        onProblem,
        options.sessionCheckRetryMs
    );
    const alliances = new LiveAlliances(options.relay, services.live, options.reads, onProblem);
    const admissions = new WeakMap<FastifyRequest, Admission>();
    const stopListening = options.relay.onMissed(() => {
        connections.resyncAll();
        // Both read as background work. The sessions come first, so that an ended one's sockets
        // leave their alliance's feed before it is read again.
        sessionEnds.missed();
        alliances.missed();
    });
    /** For good: a socket that opens later is closed too. May be called again, to wait. */
    const closeSockets = async () => {
        stopListening();
        void sessionEnds.stop();
        void alliances.stop();
        await connections.closeAll();
    };
    options.outdated?.addEventListener("abort", () => void closeSockets(), { once: true });

    // Node has left the connection of an upgrade to the plugin (see mayUpgrade), which ends the one
    // of a refused upgrade only when its own onRequest hook has run. The hooks that refuse for the
    // whole server come before that one, and a connection left open would hold up the shutdown. An
    // upgrade that is granted gets no response, so this doesn't run for it.
    app.addHook("onResponse", async ({ raw }) => {
        // Node sets it for the requests it upgrades; its types lack it.
        if ("upgrade" in raw && raw.upgrade === true) {
            raw.socket.destroy();
        }
    });
    app.register(websocket, {
        options: { maxPayload: MAX_CLIENT_MESSAGE_BYTES },
        // Instead of the plugin's own, which closes without a code and waits for no client.
        // Fastify gives a hook 10 seconds here, so the reads in progress, of sessions and of
        // alliances, are only told to stop.
        preClose: closeSockets,
    });

    app.register(async (live) => {
        // Once nothing connects anymore, and before the app's own hook closes the database pool:
        // the hooks of a plugin run before those of the app around it.
        live.addHook("onClose", async () => {
            await Promise.all([sessionEnds.stop(), alliances.stop()]);
        });

        // Takes no Idempotency-Key: a second ticket changes nothing (see action-keys.ts).
        live.post("/live/ticket", async (request, reply) => {
            const ticket = await services.live.issueTicket(await callers.callerOf(request));

            return reply.status(StatusCodes.CREATED).send(ticket);
        });

        live.get(
            LIVE_PATH,
            {
                websocket: true,
                preHandler: async (request, reply) => {
                    // Not a 404, which means the base doesn't exist (see mayUpgrade).
                    if (!request.ws) {
                        reply.headers(ASK_FOR_WEBSOCKET);
                        throw LiveErrors.WEBSOCKET_REQUIRED(
                            "connect with a WebSocket, on a connection with no request in progress"
                        );
                    }

                    // Spent first, whatever comes of this connect: a ticket in a URL may have
                    // been seen on its way, so it opens nothing later. Only the refusals of the
                    // whole server and of the budgets, and the one above, come before, and leave
                    // the ticket as it is: they do no work on the database.
                    const tickets = ticketsIn(request.query);
                    const ticket =
                        tickets.length > 0 ? await services.live.spendTickets(tickets) : null;
                    const { baseId } = LiveQuery.parse(request.query);
                    // A header is used when there is one.
                    const useHeader = bearerTokenOf(request) !== null || tickets.length === 0;
                    if (!useHeader && tickets.length > 1) {
                        throw LiveErrors.TOO_MANY_TICKETS("send one ticket");
                    }
                    const caller = useHeader
                        ? await callers.callerOf(request)
                        : await services.live.accessOf(ticket);
                    await services.live.requireOwnBase(caller.accountId, baseId);
                    admissions.set(request, { caller, baseId });
                },
            },
            async (socket, request) => {
                const admission = admissions.get(request);
                if (!admission) {
                    socket.close(LiveCloseCodes.TRY_AGAIN_LATER, "not admitted");
                    return;
                }
                const { caller, baseId } = admission;
                const connection = new LiveConnection(socket, caller.sessionId);
                connections.add(connection);
                if (connection.isEnding) {
                    return;
                }

                socket.on("message", () =>
                    connection.close(LiveCloseCodes.POLICY_VIOLATION, "send nothing")
                );
                connection.after(services.live.millisecondsUntil(caller.expiresAt), () =>
                    connection.close(LiveCloseCodes.EXPIRED, "access token expired")
                );
                // Before the hello is read, so that nothing falls between the two.
                for (const topic of liveTopicsOf(baseId)) {
                    connection.onClose(
                        options.relay.subscribe(topic, (envelope) => connection.send(envelope))
                    );
                }

                try {
                    // Its session may have ended since the check before the upgrade.
                    await sessionEnds.follow(connection, caller.accountId);
                    if (!connection.isEnding) {
                        await alliances.open(connection, baseId);
                    }
                } catch (error) {
                    if (connection.isEnding) {
                        // Nobody waits for it: its session ended, or the server takes no players.
                        return;
                    }
                    request.log.warn({ err: error }, "couldn't say hello on a live socket");
                    connection.close(LiveCloseCodes.TRY_AGAIN_LATER, "try again later");
                }
            }
        );
    });
}
