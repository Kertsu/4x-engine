import type { NewAccountLimit } from "@4x-engine/application";
import { MS_PER_HOUR, MS_PER_SECOND, RateLimited, type Clock } from "@4x-engine/core";
import type { FastifyInstance, FastifyRequest, onRequestHookHandler } from "fastify";

import { addressKeyOf } from "./client-address.js";
import { MAX_COUNTED_KEYS, WindowCounter } from "./window-counter.js";

/** Requests to the sign-in routes an address may send per minute, unless configured. */
export const DEFAULT_AUTH_REQUESTS_PER_MINUTE = 30;

/** Accounts an address may create per hour, unless configured. */
export const DEFAULT_AUTH_NEW_ACCOUNTS_PER_HOUR = 20;

const MS_PER_MINUTE = 60 * MS_PER_SECOND;

export type AuthRateLimitOptions = {
    /**
     * Requests to `/auth/*` and `POST /accounts` an address may send per minute; 0 turns the
     * limit off. Default 30.
     */
    requestsPerMinute?: number;
    /**
     * Accounts an address may create per hour, by signing in or with `POST /accounts`; 0 turns
     * the limit off. Default 20.
     */
    newAccountsPerHour?: number;
    /** Where the windows' time comes from: the server's clock, which tests move. */
    clock: Clock;
    /** The most addresses each limit keeps; see WindowCounter. */
    maxAddresses?: number;
};

/** The limits on signing in, per address (see addressKeyOf). */
export type AuthRateLimits = {
    /** The new accounts the request's address has left, or undefined when that isn't limited. */
    newAccountsOf(request: FastifyRequest): NewAccountLimit | undefined;
};

/**
 * Limits what each address may do on the routes that need no account: the requests to `/auth/*`
 * and `POST /accounts`, refused before their body is read, and the accounts it creates, which
 * the routes that create one take from `newAccountsOf`. Either answers `429 RATE_LIMITED` with
 * `Retry-After`. Counted in this server's memory: each server has its own count.
 *
 * Must be called before any route is registered.
 */
export function registerAuthRateLimits(
    app: FastifyInstance,
    {
        requestsPerMinute = DEFAULT_AUTH_REQUESTS_PER_MINUTE,
        newAccountsPerHour = DEFAULT_AUTH_NEW_ACCOUNTS_PER_HOUR,
        clock,
        maxAddresses = MAX_COUNTED_KEYS,
    }: AuthRateLimitOptions
): AuthRateLimits {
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
            if ([route.method].flat().some((method) => isAuthRoute(method, route.url))) {
                route.onRequest = [limitRequest, ...[route.onRequest ?? []].flat()];
            }
        });
    }

    const accounts =
        newAccountsPerHour > 0
            ? new WindowCounter(newAccountsPerHour, MS_PER_HOUR, maxAddresses)
            : null;

    return {
        newAccountsOf(request) {
            if (!accounts) {
                return undefined;
            }

            const address = addressKeyOf(request.ip);
            return {
                take: () => accounts.take(address, now()),
                refusal: () => new RateLimited(accounts.retryAfterSeconds(address, now())),
            };
        },
    };
}

/** The routes these limits are for: those under `/auth/`, and `POST /accounts`. */
export function isAuthRoute(method: string, url: string): boolean {
    return url.startsWith("/auth/") || (method === "POST" && url === "/accounts");
}
