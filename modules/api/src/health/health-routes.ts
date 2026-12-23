import type { FastifyInstance, FastifyRequest } from "fastify";

/** The routes a host polls, in one place for the checks that treat them apart. */
export const HEALTH_ROUTES = {
    health: "/health",
    ready: "/ready",
} as const;

/** A host asks every few seconds, and a log line for each would bury the others. */
const QUIET = { logLevel: "silent" } as const;

/**
 * `GET /health` answers 200 as long as the process runs, and `GET /ready` 200 while this server
 * takes players' requests. Neither needs a session or reads the database, and neither says more
 * than that. A server that stops answers both with 503, as every request (Fastify does that).
 * Throws nothing.
 */
export function registerHealthRoutes(app: FastifyInstance) {
    app.get(HEALTH_ROUTES.health, QUIET, () => ({ status: "ok" }));

    // Not the database: when it can't be reached, it can't be for any server, and every request
    // already gets SERVER_BUSY to try again. A host that took all servers out would answer worse.
    app.get(HEALTH_ROUTES.ready, QUIET, () => ({ status: "ready" }));
}

/**
 * While `refusal` gives an error, answers every new request but `GET /health` with it, so
 * `GET /ready` fails too. It asks when the request arrives, before any other hook or the route, and
 * again once the body has arrived, before the route: so the request reads nothing, saves no key and
 * changes nothing. A request past both runs as usual. Must be called before any route is
 * registered, and before the hooks that would read a session or a key.
 */
export function refuseRequests(app: FastifyInstance, refusal: () => Error | undefined) {
    const refuse = async (request: FastifyRequest) => {
        const error = request.routeOptions.url === HEALTH_ROUTES.health ? undefined : refusal();
        if (error) {
            throw error;
        }
    };
    app.addHook("onRequest", refuse);
    app.addHook("preHandler", refuse);
}
