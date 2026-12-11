import { CommonErrors, MS_PER_HOUR } from "@4x-engine/core";

import { safeEquals } from "../security/dev-authenticator.js";
import type { RouteContext } from "../shared/route-context.js";

/** Arrival rows are kept this long past the point they are unneeded, unless configured. */
export const DEFAULT_PRUNE_MARGIN_MS = 24 * MS_PER_HOUR;

export type MaintenanceOptions = {
    /** The bearer token the maintenance routes require. */
    maintenanceToken: string;
    /** How long past the point they are unneeded arrival rows are kept. */
    pruneMarginMs: number;
};

/** Housekeeping routes, for operators only: they check a token of their own, not an account. */
export function registerMaintenanceRoutes(
    { app, services }: RouteContext,
    options: MaintenanceOptions
) {
    app.post("/maintenance/prune", async (request) => {
        if (
            !safeEquals(`Bearer ${options.maintenanceToken}`, request.headers.authorization ?? "")
        ) {
            throw CommonErrors.UNAUTHORIZED();
        }

        // Finalising first settles colonies whose work could still score in a finished window.
        const finalizedWindows = await services.events.finalizeDueWindows();

        return {
            ...(await services.maintenance.pruneArrivals(options.pruneMarginMs)),
            finalizedWindows,
        };
    });
}
