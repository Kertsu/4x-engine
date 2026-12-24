import { safeEquals } from "@4x-engine/application";
import { CommonErrors, MS_PER_HOUR } from "@4x-engine/core";

import type { RouteContext } from "../shared/route-context.js";

/** Rows are kept this long past the point they are unneeded, unless configured. */
export const DEFAULT_PRUNE_MARGIN_MS = 24 * MS_PER_HOUR;

export type MaintenanceOptions = {
    /** The bearer token the maintenance routes require. */
    maintenanceToken: string;
    /** How long past the point they are unneeded rows are kept. */
    pruneMarginMs: number;
    /** The signal of now, aborted once no more work may start: it ends a pass between two steps. */
    stopping?: () => AbortSignal;
};

/** Housekeeping routes, for operators only: they check a token of their own, not an account. */
export function registerMaintenanceRoutes(
    { app, services }: RouteContext,
    options: MaintenanceOptions
) {
    const requireMaintenance = (authorization: string | undefined) => {
        if (!safeEquals(`Bearer ${options.maintenanceToken}`, authorization ?? "")) {
            throw CommonErrors.UNAUTHORIZED();
        }
    };

    app.post("/maintenance/prune", async (request) => {
        requireMaintenance(request.headers.authorization);

        return services.maintenance.run(options.pruneMarginMs, options.stopping?.());
    });

    // Only with an adapter: without one, there is nothing to send.
    const dispatcher = services.notificationDispatcher;
    if (dispatcher) {
        app.post("/maintenance/notifications", async (request) => {
            requireMaintenance(request.headers.authorization);

            return dispatcher.dispatch(options.stopping?.());
        });
    }
}
