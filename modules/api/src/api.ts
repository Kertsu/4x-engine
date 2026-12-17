import { safeEquals, type Services } from "@4x-engine/application";
import { CommonErrors, type ClientFloor, type ClientPack } from "@4x-engine/core";
import Fastify, { type FastifyInstance } from "fastify";

import { registerAccountRoutes } from "./account/account-routes.js";
import { requireActionKeys } from "./action/action-keys.js";
import { registerAllianceAnnouncementRoutes } from "./alliance-announcement/alliance-announcement-routes.js";
import { registerAllianceBuildHelpRoutes } from "./alliance-build-help/alliance-build-help-routes.js";
import { registerAllianceRoutes } from "./alliance/alliance-routes.js";
import { registerBaseRoutes } from "./base/base-routes.js";
import { registerChatRoutes } from "./chat/chat-routes.js";
import { refuseOldClients } from "./client/client-floor.js";
import { registerContentRoutes, sendPackHash } from "./content/content-routes.js";
import { registerDropRoutes } from "./drop/drop-routes.js";
import { registerErrorHandler } from "./error/error-handler.js";
import { registerEventAdminRoutes, registerEventRoutes } from "./event/event-routes.js";
import { registerGameTimeRoutes } from "./game-time/game-time-routes.js";
import { refuseRequests, registerHealthRoutes } from "./health/health-routes.js";
import {
    DEFAULT_PRUNE_MARGIN_MS,
    registerMaintenanceRoutes,
} from "./maintenance/maintenance-routes.js";
import { registerMapRoutes } from "./map/map-routes.js";
import { registerMarchRoutes } from "./march/march-routes.js";
import { registerPrizeRoutes } from "./prize/prize-routes.js";
import { registerProfileRoutes } from "./profile/profile-routes.js";
import { registerQuestRoutes } from "./quest/quest-routes.js";
import { registerRallyRoutes } from "./rally/rally-routes.js";
import { registerReceiptRoutes } from "./receipt/receipt-routes.js";
import { registerReinforcementRoutes } from "./reinforcement/reinforcement-routes.js";
import { registerReportRoutes } from "./report/report-routes.js";
import { registerScoutRoutes } from "./scout/scout-routes.js";
import { CallerResolver } from "./security/caller-resolver.js";
import { registerSessionRoutes } from "./session/session-routes.js";
import type { RouteContext } from "./shared/route-context.js";
import { registerSignInRoutes } from "./sign-in/sign-in-routes.js";
import { registerStoreRoutes } from "./store/store-routes.js";
import { registerTransferRoutes } from "./transfer/transfer-routes.js";
import { registerVipRoutes } from "./vip/vip-routes.js";
import { registerWorldAdminRoutes, registerWorldRoutes } from "./world/world-routes.js";

export type ApiOptions = {
    logger?: boolean;
    /**
     * Enables `POST /maintenance/prune` for callers that send it as a bearer token. Without it
     * the route doesn't exist.
     */
    maintenanceToken?: string;
    /** How long past the point they are unneeded arrival rows are kept (default 24 h). */
    pruneMarginMs?: number;
    /**
     * Enables the `/admin` routes (event windows and schedules, worlds, matches, seasons) for callers that send it
     * as a bearer token. Without it they don't exist.
     */
    adminToken?: string;
    /**
     * The pack this server runs, as clients see it: serves its manifest and files under
     * `/content`, and names its hash in `X-Pack-Hash` on every answer. Without it neither exists.
     */
    pack?: ClientPack;
    /**
     * Aborted when the server stops, or must start no more work: a maintenance pass in progress then
     * starts no other step.
     */
    stopping?: AbortSignal;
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
};

/** The HTTP API over `services`: every route, with request validation and error mapping. */
export function buildApi(services: Services, options: ApiOptions = {}): FastifyInstance {
    const app = Fastify({ logger: options.logger ?? false });
    const callers = new CallerResolver(services.authenticator);
    const context: RouteContext = { app, services, callers };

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

    registerAccountRoutes(context);
    registerSessionRoutes(context);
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
    registerAllianceBuildHelpRoutes(context);
    registerChatRoutes(context);
    registerGameTimeRoutes(context);
    registerMapRoutes(context);
    registerEventRoutes(context);
    registerPrizeRoutes(context);
    registerQuestRoutes(context);
    registerWorldRoutes(context);
    registerStoreRoutes(context);
    registerDropRoutes(context);
    registerVipRoutes(context);
    registerSignInRoutes(context);
    registerReceiptRoutes(context);
    registerHealthRoutes(app);
    if (options.pack) {
        registerContentRoutes(context, options.pack);
    }

    const { adminToken } = options;
    if (adminToken) {
        const requireAdmin = (authorization: string | undefined) => {
            if (!safeEquals(`Bearer ${adminToken}`, authorization ?? "")) {
                throw CommonErrors.UNAUTHORIZED();
            }
        };
        registerEventAdminRoutes(context, requireAdmin);
        registerWorldAdminRoutes(context, requireAdmin);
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
