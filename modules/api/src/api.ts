import type { Services } from "@4x-engine/application";
import Fastify, { type FastifyInstance } from "fastify";

import { registerAccountRoutes } from "./account/account-routes.js";
import { registerAllianceAnnouncementRoutes } from "./alliance-announcement/alliance-announcement-routes.js";
import { registerAllianceBuildHelpRoutes } from "./alliance-build-help/alliance-build-help-routes.js";
import { registerAllianceRoutes } from "./alliance/alliance-routes.js";
import { registerColonyRoutes } from "./colony/colony-routes.js";
import { registerErrorHandler } from "./error/error-handler.js";
import {
    DEFAULT_PRUNE_MARGIN_MS,
    registerMaintenanceRoutes,
} from "./maintenance/maintenance-routes.js";
import { registerMapRoutes } from "./map/map-routes.js";
import { registerMarchRoutes } from "./march/march-routes.js";
import { registerReportRoutes } from "./report/report-routes.js";
import { CallerResolver } from "./security/caller-resolver.js";
import type { RouteContext } from "./shared/route-context.js";

export type ApiOptions = {
    logger?: boolean;
    /**
     * Enables `POST /maintenance/prune` for callers that send it as a bearer token. Without it
     * the route doesn't exist.
     */
    maintenanceToken?: string;
    /** How long past the point they are unneeded arrival rows are kept (default 24 h). */
    pruneMarginMs?: number;
};

/** The HTTP API over `services`: every route, with request validation and error mapping. */
export function buildApi(services: Services, options: ApiOptions = {}): FastifyInstance {
    const app = Fastify({ logger: options.logger ?? false });
    const context: RouteContext = { app, services, callers: new CallerResolver(services.accounts) };

    registerErrorHandler(app);

    registerAccountRoutes(context);
    registerColonyRoutes(context);
    registerMarchRoutes(context);
    registerReportRoutes(context);
    registerAllianceRoutes(context);
    registerAllianceAnnouncementRoutes(context);
    registerAllianceBuildHelpRoutes(context);
    registerMapRoutes(context);

    if (options.maintenanceToken) {
        registerMaintenanceRoutes(context, {
            maintenanceToken: options.maintenanceToken,
            pruneMarginMs: options.pruneMarginMs ?? DEFAULT_PRUNE_MARGIN_MS,
        });
    }

    return app;
}
