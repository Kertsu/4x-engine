import { StatusCodes } from "http-status-codes";

import type { RouteContext } from "../shared/route-context.js";

/**
 * Ending sessions. These take no Idempotency-Key (see action-keys.ts): a second copy finds the
 * session revoked and gets SESSION_REVOKED.
 */
export function registerSessionRoutes({ app, services, callers }: RouteContext) {
    app.post("/auth/logout", async (request, reply) => {
        await services.sessions.logout(await callers.callerOf(request));

        return reply.status(StatusCodes.NO_CONTENT).send();
    });

    app.post("/auth/sign-out-everywhere", async (request, reply) => {
        await services.sessions.signOutEverywhere(await callers.callerOf(request));

        return reply.status(StatusCodes.NO_CONTENT).send();
    });
}
