import type { IncomingMessage } from "node:http";

import type { Services } from "@4x-engine/application";
import type { ClientFloor, ClientPack, Clock } from "@4x-engine/core";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";

import { registerAccountAdminRoutes, registerAccountRoutes } from "./account/account-routes.js";
import { requireActionKeys } from "./action/action-keys.js";
import { registerAdminAuditRoutes } from "./admin/admin-audit-routes.js";
import { registerAllianceAnnouncementRoutes } from "./alliance-announcement/alliance-announcement-routes.js";
import { registerAllianceBrowserRoutes } from "./alliance-browser/alliance-browser-routes.js";
import { registerAllianceBuildHelpRoutes } from "./alliance-build-help/alliance-build-help-routes.js";
import { registerAllianceInviteRoutes } from "./alliance-invite/alliance-invite-routes.js";
import { registerAllianceRoutes } from "./alliance/alliance-routes.js";
import { registerArrivalAdminRoutes } from "./arrival/arrival-routes.js";
import { registerBaseRoutes } from "./base/base-routes.js";
import { registerChatRoutes } from "./chat/chat-routes.js";
import { refuseOldClients } from "./client/client-floor.js";
import { registerCommanderRoutes } from "./commander/commander-routes.js";
import { registerContentRoutes, sendPackHash } from "./content/content-routes.js";
import { registerDropRoutes } from "./drop/drop-routes.js";
import { registerErrorHandler } from "./error/error-handler.js";
import { registerEventAdminRoutes, registerEventRoutes } from "./event/event-routes.js";
import { registerGameTimeRoutes } from "./game-time/game-time-routes.js";
import { refuseRequests, registerHealthRoutes } from "./health/health-routes.js";
import { registerIdentityRoutes } from "./identity/identity-routes.js";
import { registerLiveRoutes, type LiveOptions } from "./live/live-routes.js";
import { ticketAccountOf } from "./live/live-tickets.js";
import { mayUpgrade } from "./live/live-upgrades.js";
import {
    DEFAULT_PRUNE_MARGIN_MS,
    registerMaintenanceRoutes,
} from "./maintenance/maintenance-routes.js";
import { registerMapRoutes } from "./map/map-routes.js";
import { registerMarchRoutes } from "./march/march-routes.js";
import { registerNotificationRoutes } from "./notification/notification-routes.js";
import { registerPowerLeaderboardRoutes } from "./power/power-leaderboard-routes.js";
import { registerPrizeRoutes } from "./prize/prize-routes.js";
import { registerProfileRoutes } from "./profile/profile-routes.js";
import { registerQuestRoutes } from "./quest/quest-routes.js";
import { registerRallyRoutes } from "./rally/rally-routes.js";
import {
    registerAccountRateLimits,
    type AccountRateLimitOptions,
} from "./rate-limit/account-rate-limits.js";
import {
    registerAuthRateLimits,
    type AuthRateLimitOptions,
} from "./rate-limit/auth-rate-limits.js";
import { registerReceiptRoutes } from "./receipt/receipt-routes.js";
import { registerReinforcementRoutes } from "./reinforcement/reinforcement-routes.js";
import { registerReportRoutes } from "./report/report-routes.js";
import { registerScoutRoutes } from "./scout/scout-routes.js";
import { guardAdminRoutes } from "./security/admin-access.js";
import { CallerResolver } from "./security/caller-resolver.js";
import { registerSessionRoutes } from "./session/session-routes.js";
import type { RouteContext } from "./shared/route-context.js";
import { registerSignInRoutes } from "./sign-in/sign-in-routes.js";
import { registerStoreRoutes } from "./store/store-routes.js";
import { registerTransferRoutes } from "./transfer/transfer-routes.js";
import { registerVipRoutes } from "./vip/vip-routes.js";
import { registerWorldAdminRoutes, registerWorldRoutes } from "./world/world-routes.js";

/**
 * Which proxies in front of the server are believed when they say, in `X-Forwarded-For`, whom a
 * request came from: how many there are, or their addresses and ranges (`10.0.0.0/8`, and the
 * names `loopback`, `linklocal` and `uniquelocal`). Without it the address is the connection's.
 */
export type TrustProxy = number | ReadonlyArray<string>;

export type ApiOptions = {
    /** Where the server and its requests log; without it nothing is logged. */
    logger?: FastifyBaseLogger;
    /** Whose address a request is from; by default the connection's, whatever its headers say. */
    trustProxy?: TrustProxy;
    /** The limits on signing in per address. On by default (see registerAuthRateLimits). */
    authRateLimits?: Partial<AuthRateLimitOptions>;
    /**
     * The budgets of each account on the game's routes. On by default (see
     * registerAccountRateLimits).
     */
    accountRateLimits?: Partial<AccountRateLimitOptions>;
    /** The server's clock, for the windows of the limits. The system's by default. */
    clock?: Clock;
    /**
     * Enables `POST /maintenance/prune` for callers that send it as a bearer token. Without it
     * the route doesn't exist.
     */
    maintenanceToken?: string;
    /** How long past the point they are unneeded arrival rows are kept (default 24 h). */
    pruneMarginMs?: number;
    /**
     * Enables the `/admin` routes (accounts, event windows and schedules, worlds, matches, seasons,
     * arrivals, the audit log) for callers that send it as a bearer token, with their name in
     * `X-Admin-Actor`. Without it they don't exist.
     */
    adminToken?: string;
    /**
     * The pack this server runs, as clients see it: serves its manifest and files under
     * `/content`, and names its hash in `X-Pack-Hash` on every answer. Without it neither exists.
     */
    pack?: ClientPack;
    /**
     * The signal of now, aborted while the server must start no more work, for good or for a while:
     * a maintenance pass keeps the one of its start, and starts no other step once it is aborted.
     */
    stopping?: () => AbortSignal;
    /**
     * Why the server takes no request now, such as `PACK_OUTDATED`; undefined while it does. Every
     * new request but `GET /health` then gets that error.
     */
    refusal?: () => Error | undefined;
    /**
     * The oldest app version of each platform, from the pack this server runs: an older app gets
     * `CLIENT_UPDATE_REQUIRED` on most routes. Without it any app may use every route.
     */
    clientFloor?: ClientFloor;
    /** Enables the live socket and its tickets. Without it neither route exists. */
    live?: LiveOptions;
};

const SYSTEM_CLOCK: Clock = { now: () => new Date() };

/**
 * Fastify's form of `trustProxy`. A count becomes a function that trusts that many hops before
 * the server: Fastify now trusts nothing for a count, since a client that reaches the server
 * past its proxies could name any address.
 */
function trustProxyOption(trustProxy: TrustProxy | undefined) {
    if (typeof trustProxy === "number") {
        return (_address: string, hop: number) => hop < trustProxy;
    }

    return trustProxy && [...trustProxy];
}

/** The HTTP API over `services`: every route, with request validation and error mapping. */
export function buildApi(services: Services, options: ApiOptions = {}): FastifyInstance {
    const trustProxy = trustProxyOption(options.trustProxy);
    const http = options.live && {
        shouldUpgradeCallback: (request: IncomingMessage) => mayUpgrade(app.server, request),
    };
    const app: FastifyInstance = Fastify(
        options.logger
            ? { loggerInstance: options.logger, trustProxy, http }
            : { logger: false, trustProxy, http }
    );
    const callers = new CallerResolver(services.authenticator);
    const clock = options.clock ?? SYSTEM_CLOCK;
    const rateLimits = registerAuthRateLimits(app, { clock, ...options.authRateLimits });
    // On each route's own onRequest, which Fastify runs after the server's: so a server that takes
    // no requests, and the floor of app versions, refuse a request before it takes from a budget.
    registerAccountRateLimits(
        app,
        (request) => callers.signedAccountOf(request) ?? ticketAccountOf(request, services.live),
        { clock, ...options.accountRateLimits }
    );
    const context: RouteContext = { app, services, callers, rateLimits };

    if (options.pack) {
        sendPackHash(app, options.pack.manifest.hash);
    }
    registerErrorHandler(app);
    if (options.refusal) {
        refuseRequests(app, options.refusal);
    }
    if (options.clientFloor) {
        refuseOldClients(app, options.clientFloor);
    }
    requireActionKeys(app, services, callers);
    const { adminToken } = options;
    if (adminToken) {
        guardAdminRoutes(app, adminToken);
    }

    registerAccountRoutes(context);
    registerSessionRoutes(context);
    registerIdentityRoutes(context);
    registerBaseRoutes(context);
    registerProfileRoutes(context);
    registerMarchRoutes(context);
    registerRallyRoutes(context);
    registerReinforcementRoutes(context);
    registerTransferRoutes(context);
    registerScoutRoutes(context);
    registerReportRoutes(context);
    registerAllianceRoutes(context);
    registerAllianceAnnouncementRoutes(context);
    registerAllianceBrowserRoutes(context);
    registerAllianceBuildHelpRoutes(context);
    registerAllianceInviteRoutes(context);
    registerChatRoutes(context);
    registerNotificationRoutes(context);
    registerGameTimeRoutes(context);
    registerMapRoutes(context);
    registerEventRoutes(context);
    registerPowerLeaderboardRoutes(context);
    registerPrizeRoutes(context);
    registerQuestRoutes(context);
    registerWorldRoutes(context);
    registerStoreRoutes(context);
    registerDropRoutes(context);
    registerCommanderRoutes(context);
    registerVipRoutes(context);
    registerSignInRoutes(context);
    registerReceiptRoutes(context);
    registerHealthRoutes(app);
    if (options.pack) {
        registerContentRoutes(context, options.pack);
    }
    if (options.live) {
        registerLiveRoutes(context, options.live);
    }

    if (adminToken) {
        registerAccountAdminRoutes(context);
        registerEventAdminRoutes(context);
        registerWorldAdminRoutes(context);
        registerArrivalAdminRoutes(context);
        registerAdminAuditRoutes(context);
    }

    if (options.maintenanceToken) {
        registerMaintenanceRoutes(context, {
            maintenanceToken: options.maintenanceToken,
            pruneMarginMs: options.pruneMarginMs ?? DEFAULT_PRUNE_MARGIN_MS,
            stopping: options.stopping,
        });
    }

    return app;
}
