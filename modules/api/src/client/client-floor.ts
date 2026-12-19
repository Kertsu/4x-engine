import { requireClientFloor, type ClientFloor } from "@4x-engine/core";
import type { FastifyInstance } from "fastify";

import { clientHeadersOf } from "./client-headers.js";

/** The routes any app may use, however old, each with why. Every other route checks the floor. */
const ROUTES_FOR_ANY_APP = new Map([
    ["GET /content/manifest", "an old app reads which version it needs from the pack"],
    [
        "GET /content/files/:hash",
        "its answer is the same for everyone and kept by caches, which don't tell apps apart",
    ],
    ["POST /auth/refresh", "an app that must update keeps its session until it is updated"],
    ["POST /auth/logout", "a player may always end their session"],
    ["POST /auth/sign-out-everywhere", "a player may always end their sessions"],
    ["POST /accounts/me/deletion", "a player may always ask for their account to be deleted"],
    ["POST /bases/:baseId/receipts", "a player who paid gets what they paid for"],
    ["GET /health", "for the host, which is no app"],
    ["GET /ready", "for the host, which is no app"],
]);

/** Routes that aren't a player's: operators call them with tokens of their own, from no app. */
const PREFIXES_FOR_ANY_APP = ["/admin/", "/maintenance/"];

/**
 * Answers a request from an app older than `floor` allows for its platform with
 * `CLIENT_UPDATE_REQUIRED`, on every route but those listed above, a URL that is no route too. It
 * goes by the route the request matched, not by the text of its URL. Its hook runs before the
 * session, the body and the `Idempotency-Key` are read, so it reads no database and saves nothing,
 * and the same request runs once the app is updated. Must be called after `refuseRequests`: a
 * server that is starting or outdated sends the app on to one that takes requests, whose pack
 * decides. A request without the headers, or with ones it can't read, goes on. Throws nothing; its
 * hook throws `CLIENT_UPDATE_REQUIRED`.
 */
export function refuseOldClients(app: FastifyInstance, floor: ClientFloor) {
    if (Object.keys(floor).length === 0) {
        return;
    }

    app.addHook("onRequest", async (request) => {
        const { method, url } = request.routeOptions;
        if (url !== undefined && isForAnyApp(method, url)) {
            return;
        }

        const { platform, version } = clientHeadersOf(request);
        if (platform && version) {
            requireClientFloor(floor, platform, version);
        }
    });
}

function isForAnyApp(method: string | ReadonlyArray<string>, url: string): boolean {
    // Fastify answers HEAD with the GET route's handler.
    const name = `${method === "HEAD" ? "GET" : String(method)} ${url}`;

    return (
        ROUTES_FOR_ANY_APP.has(name) ||
        PREFIXES_FOR_ANY_APP.some((prefix) => url.startsWith(prefix))
    );
}
