import type { FastifyInstance } from "fastify";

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
