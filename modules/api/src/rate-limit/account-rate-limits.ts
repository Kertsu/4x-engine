import { RateLimited, type Clock, type SignedAccount } from "@4x-engine/core";
import type { FastifyInstance, FastifyRequest, onRequestHookHandler } from "fastify";

import { CONTENT_ROUTES } from "../content/content-routes.js";
import { HEALTH_ROUTES } from "../health/health-routes.js";
import { isAuthRoute } from "./auth-rate-limits.js";
import { addressKeyOf } from "./client-address.js";
import { TokenBuckets, type Budget } from "./token-buckets.js";
import { MAX_COUNTED_KEYS, WindowCounter } from "./window-counter.js";

/** The budget of writes (every method but GET and HEAD) per account, unless configured. */
export const DEFAULT_WRITES_BUDGET: Budget = { perSecond: 10, burst: 20 };

/** The budget of reads (GET and HEAD) per account, unless configured. */
export const DEFAULT_READS_BUDGET: Budget = { perSecond: 20, burst: 40 };

/** At most one warning per account in this time. */
const WARNING_INTERVAL_MS = 60_000;

/** The methods that only read. Every other one counts as a write. */
const READING_METHODS = new Set(["GET", "HEAD"]);

/**
 * Routes that no account's budget covers: an operator's, with a token of their own; a store's
 * notifications, which come from no account; the checks of a load balancer, which must always
 * get through; and the pack's files, which this server sends from memory without a session, and
 * which many players behind one address download at once after a patch, mostly without a token.
 */
const EXEMPT_PREFIXES = ["/admin/", "/maintenance/", "/webhooks/"];
const EXEMPT_ROUTES = new Set<string>([
    HEALTH_ROUTES.health,
    HEALTH_ROUTES.ready,
    CONTENT_ROUTES.file,
]);

export type AccountRateLimitOptions = {
    /** Writes per account; null turns the budget off. Default DEFAULT_WRITES_BUDGET. */
    writes?: Budget | null;
    /** Reads per account; null turns the budget off. Default DEFAULT_READS_BUDGET. */
    reads?: Budget | null;
    /** Where the buckets' time comes from: the server's clock, which tests move. */
    clock: Clock;
    /** The most accounts and addresses each budget keeps; see TokenBuckets. */
    maxKeys?: number;
};

/** The two budgets, by their name in the warning. */
type Budgets = { writes: TokenBuckets | null; reads: TokenBuckets | null };

/**
 * Limits how fast each account may call the game's routes, with one budget for writes and one for
 * reads (see TokenBuckets), across all of them. A request is counted against the account that
 * `signedAccountOf` gives for it: the one its bearer token, or on the live socket its ticket,
 * names, read from the signature alone. One without such a token counts against its address (see
 * addressKeyOf), as the limits on signing in count.
 * A token whose time is up counts against its account too, but in buckets of their own beside
 * the account's, of the same sizes: neither a neighbour at the same address nor whoever holds an
 * old token can then use up what the account's valid tokens have, or keep a player from the
 * `ACCESS_TOKEN_EXPIRED` that makes its client refresh. They are one pair per account, whatever
 * the token, and share the buckets' bound on keys.
 *
 * Over the budget a request gets `429 RATE_LIMITED` with `Retry-After`, refused when it arrives,
 * before its body is read and before any database work. The first refusal of an account in a
 * minute, with a valid or an expired token, logs a warning with the account, the budget, the
 * route and whether the token had expired; an address's refusals log nothing.
 *
 * The routes of `registerAuthRateLimits`, the operators' and the stores' routes, the health
 * checks and the pack's files aren't counted. A request that a server starting or outdated
 * refuses, or that the floor of the app versions refuses, takes nothing either: those refusals
 * are hooks of the whole server, which run before this one of the route. Counted in this
 * server's memory: each server has its own buckets.
 *
 * Must be called before any route is registered.
 */
export function registerAccountRateLimits(
    app: FastifyInstance,
    signedAccountOf: (request: FastifyRequest) => SignedAccount | null,
    {
        writes = DEFAULT_WRITES_BUDGET,
        reads = DEFAULT_READS_BUDGET,
        clock,
        maxKeys = MAX_COUNTED_KEYS,
    }: AccountRateLimitOptions
) {
    const budgets: Budgets = {
        writes: writes && new TokenBuckets(writes, maxKeys),
        reads: reads && new TokenBuckets(reads, maxKeys),
    };
    if (!budgets.writes && !budgets.reads) {
        return;
    }
    const warnings = new WindowCounter(1, WARNING_INTERVAL_MS, maxKeys);

    const limitRequest: onRequestHookHandler = (request, _reply, done) => {
        if (isExempt(request.method, request.routeOptions.url ?? "")) {
            done();
            return;
        }
        const budget = READING_METHODS.has(request.method) ? "reads" : "writes";
        const buckets = budgets[budget];
        if (!buckets) {
            done();
            return;
        }

        const now = clock.now().getTime();
        const signed = signedAccountOf(request);
        const key = signed ? keyOf(signed) : `address:${addressKeyOf(request.ip)}`;
        if (buckets.take(key, now)) {
            done();
            return;
        }

        if (signed && warnings.take(signed.accountId, now)) {
            warn(request, signed, budget);
        }
        done(new RateLimited(buckets.retryAfterSeconds(key, now)));
    };

    // On the route's own onRequest, so the limit runs before its body is read, and only on the
    // routes it is for.
    app.addHook("onRoute", (route) => {
        if ([route.method].flat().some((method) => !isExempt(method, route.url))) {
            route.onRequest = [limitRequest, ...[route.onRequest ?? []].flat()];
        }
    });
}

/** Whose buckets an account's request takes from: those of its expired tokens are apart. */
function keyOf({ accountId, expired }: SignedAccount): string {
    return expired ? `expired:${accountId}` : `account:${accountId}`;
}

/** The warning of an account's refusal: nothing about the player but the account's id. */
function warn(
    request: FastifyRequest,
    { accountId, expired }: SignedAccount,
    budget: keyof Budgets
) {
    request.log.warn(
        {
            accountId,
            budget,
            expiredToken: expired,
            route: `${request.method} ${request.routeOptions.url}`,
        },
        "account rate limited"
    );
}

function isExempt(method: string, url: string): boolean {
    return (
        isAuthRoute(method, url) ||
        EXEMPT_ROUTES.has(url) ||
        EXEMPT_PREFIXES.some((prefix) => url.startsWith(prefix))
    );
}
