import { MS_PER_SECOND, RateLimited, type Clock } from "@4x-engine/core";
import type { FastifyInstance, onRequestHookHandler } from "fastify";

import { addressKeyOf } from "./client-address.js";
import { MAX_COUNTED_KEYS, WindowCounter } from "./window-counter.js";

/** Requests to the sign-in routes an address may send per minute, unless configured. */
export const DEFAULT_AUTH_REQUESTS_PER_MINUTE = 30;

const MS_PER_MINUTE = 60 * MS_PER_SECOND;

export type AuthRateLimitOptions = {
    /**
     * Requests to `/auth/*` and `POST /accounts` an address may send per minute; 0 turns the
     * limit off. Default 30.
     */
    requestsPerMinute?: number;
    /** Where the windows' time comes from: the server's clock, which tests move. */
    clock: Clock;
    /** The most addresses each limit keeps; see WindowCounter. */
    maxAddresses?: number;
};

/**
 * Limits what each address may do on the routes that need no account: the requests to `/auth/*`
 * and `POST /accounts`, refused before their body is read with `429 RATE_LIMITED` and
 * `Retry-After`. Counted in this server's memory: each server has its own count.
 *
 * Must be called before any route is registered.
 */
export function registerAuthRateLimits(
    app: FastifyInstance,
    {
        requestsPerMinute = DEFAULT_AUTH_REQUESTS_PER_MINUTE,
        clock,
        maxAddresses = MAX_COUNTED_KEYS,
    }: AuthRateLimitOptions
): void {
    const now = () => clock.now().getTime();

    if (requestsPerMinute > 0) {
        const requests = new WindowCounter(requestsPerMinute, MS_PER_MINUTE, maxAddresses);
        const limitRequest: onRequestHookHandler = (request, _reply, done) => {
            const address = addressKeyOf(request.ip);
            if (requests.take(address, now())) {
                done();
            } else {
                done(new RateLimited(requests.retryAfterSeconds(address, now())));
            }
        };
        // On the route's own onRequest, so the limit runs before its body is read, and only on
        // the routes it is for.
        app.addHook("onRoute", (route) => {
            if ([route.method].flat().some((method) => isLimited(method, route.url))) {
                route.onRequest = [limitRequest, ...[route.onRequest ?? []].flat()];
            }
        });
    }
}

function isLimited(method: string, url: string): boolean {
    return url.startsWith("/auth/") || (method === "POST" && url === "/accounts");
}
