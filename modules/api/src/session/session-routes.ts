import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import type { RouteContext } from "../shared/route-context.js";

/** Longer than any refresh token; the service tells the rest. */
const MAX_REFRESH_TOKEN_LENGTH = 512;

const RefreshRequest = z.object({ refreshToken: z.string().max(MAX_REFRESH_TOKEN_LENGTH) });

/** Refreshing and ending sessions. None takes an Idempotency-Key (see action-keys.ts). */
export function registerSessionRoutes({ app, services, callers }: RouteContext) {
    // Takes no access token: the one the client has may have run out.
    app.post("/auth/refresh", async (request) => {
        const { refreshToken } = RefreshRequest.parse(request.body);

        return services.sessions.refresh(refreshToken);
    });

    app.post("/auth/logout", async (request, reply) => {
        await services.sessions.logout(await callers.callerOf(request));

        return reply.status(StatusCodes.NO_CONTENT).send();
    });

    app.post("/auth/sign-out-everywhere", async (request, reply) => {
        await services.sessions.signOutEverywhere(await callers.callerOf(request));

        return reply.status(StatusCodes.NO_CONTENT).send();
    });
}
