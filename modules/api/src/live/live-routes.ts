import { liveTopicsOf } from "@4x-engine/application";
import { LiveErrors, type LiveRelay, type VerifiedAccess } from "@4x-engine/core";
import websocket from "@fastify/websocket";
import type { FastifyRequest } from "fastify";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";
import type { LiveAllianceReads } from "./live-alliances.js";
import { LiveCloseCodes } from "./live-close-codes.js";
import { LiveConnection } from "./live-connection.js";
import type { LiveConnectionLimits } from "./live-connections.js";
import type { ReadEndedSessions } from "./live-session-ends.js";
import { LiveSockets } from "./live-sockets.js";
import { ticketsIn, usesTicket } from "./live-tickets.js";
import { ASK_FOR_WEBSOCKET, LIVE_PATH } from "./live-upgrades.js";

/** The client has nothing to say on the socket, so the largest message it may send is tiny. */
const MAX_CLIENT_MESSAGE_BYTES = 1024;

const LiveQuery = z.object({ baseId: UuidSchema });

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
     * The signal of now, aborted while the server takes no requests: for good, as it stops or its
     * pack is outdated, or for a while. Every socket then closes. A new signal, not aborted, lets
     * sockets open again.
     */
    stopping?: () => AbortSignal;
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
    const onProblem = (problem: string, error?: unknown) => app.log.warn({ err: error }, problem);
    const admissions = new WeakMap<FastifyRequest, Admission>();
    /** Every one whose sockets or reads haven't ended: more than one only right after a pause. */
    const open = new Set<LiveSockets>();
    const openSockets = () => {
        const signal = options.stopping?.();
        const sockets = new LiveSockets(services.live, options, onProblem);
        open.add(sockets);
        const end = async () => {
            await sockets.close();
            await sockets.readsEnded();
            open.delete(sockets);
        };
        signal?.addEventListener("abort", () => void end(), { once: true });

        return { sockets, signal };
    };
    let latest = openSockets();
    /** Those that a new socket joins. While the server takes none, they are closed and end it. */
    const socketsNow = (): LiveSockets => {
        const signal = options.stopping?.();
        if (signal !== latest.signal && !signal?.aborted) {
            latest = openSockets();
        }

        return latest.sockets;
    };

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
        preClose: async () => {
            await Promise.all([...open].map((sockets) => sockets.close()));
        },
    });

    app.register(async (live) => {
        // Once nothing connects anymore, and before the app's own hook closes the database pool:
        // the hooks of a plugin run before those of the app around it.
        live.addHook("onClose", async () => {
            await Promise.all([...open].map((sockets) => sockets.readsEnded()));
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
                    const byTicket = usesTicket(request);
                    if (byTicket && tickets.length > 1) {
                        throw LiveErrors.TOO_MANY_TICKETS("send one ticket");
                    }
                    const caller = byTicket
                        ? await services.live.accessOf(ticket)
                        : await callers.callerOf(request);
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
                const { connections, sessionEnds, alliances } = socketsNow();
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
