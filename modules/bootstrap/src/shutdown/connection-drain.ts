import type { ServerResponse } from "node:http";
import { Server } from "node:net";

import type { FastifyInstance } from "fastify";

/**
 * Lets `app.close()` finish as soon as the last request has its answer.
 *
 * Closing waits for every open connection, but closes only the ones that are idle at that moment.
 * Two kinds would hold it up: a keep-alive connection whose request was still running, and one
 * that never sent a request. So the requests in progress are told to close theirs, and whatever is
 * left after the last of them is closed here.
 *
 * It stops listening first. Fastify itself does so only after every `preClose` hook, and one of
 * them may take long, so a connection made meanwhile would come too late to be closed here.
 *
 * An answer counts as in progress until its last byte has left for the system, however slowly the
 * client reads it. So only the time limit of the shutdown ends the wait for one that doesn't.
 */
export function drainConnections(app: FastifyInstance) {
    const inProgress = new Set<ServerResponse>();
    let closing = false;

    const closeWhenFinished = () => {
        if (closing && inProgress.size === 0) {
            app.server.closeAllConnections();
        }
    };

    app.server.on("request", (_request, response) => {
        inProgress.add(response);
        response.once("close", () => {
            inProgress.delete(response);
            closeWhenFinished();
        });
    });

    app.addHook("preClose", async () => {
        closing = true;
        // An HTTP server's own `close`, which Fastify calls later, first closes the connections that
        // Node takes for idle: also one whose answer is written but still being sent, which would
        // be cut off. The idle ones are closed here, after the last answer.
        app.server.closeIdleConnections = () => {};
        // Only the net server's part of it: this stops listening, and Fastify still waits later.
        Server.prototype.close.call(app.server);
        for (const response of inProgress) {
            if (!response.headersSent) {
                response.setHeader("connection", "close");
            }
        }
        closeWhenFinished();
    });
}
