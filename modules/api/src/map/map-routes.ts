import { MapErrors, type Viewport } from "@4x-engine/core";
import { z } from "zod";

import { UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** The world, and maybe a rectangle, read from the rest of the query by viewportOf. */
const MapQuery = z.looseObject({ worldId: UuidSchema });

const MapInfoQuery = z.object({ worldId: UuidSchema });

const VIEWPORT_KEYS = ["x", "y", "width", "height"] as const;

/** Plain decimal digits only: no sign, fraction, exponent or blank. */
const DIGITS = /^[0-9]+$/;

export function registerMapRoutes({ app, services, callers }: RouteContext) {
    app.get("/map", async (request) => {
        await callers.accountIdOf(request);
        const query = MapQuery.parse(request.query);

        return services.map.getMap(query.worldId, viewportOf(query));
    });

    app.get("/map/info", async (request) => {
        await callers.accountIdOf(request);
        const { worldId } = MapInfoQuery.parse(request.query);

        return services.map.getInfo(worldId);
    });
}

/**
 * The rectangle in the query, or undefined when it names none of its four parameters. Once it
 * names one, all four must be there, each given once as plain decimal digits; the service checks
 * the numbers themselves.
 *
 * Throws `INVALID_VIEWPORT` when one of the four is missing, given twice or isn't plain digits.
 */
function viewportOf(query: Record<string, unknown>): Viewport | undefined {
    if (!VIEWPORT_KEYS.some((key) => key in query)) {
        return undefined;
    }

    const [x, y, width, height] = VIEWPORT_KEYS.map((key) => {
        const value = query[key];
        if (typeof value !== "string" || !DIGITS.test(value)) {
            throw MapErrors.INVALID_VIEWPORT(
                "give x, y, width and height each once, as whole numbers, or none of them"
            );
        }
        return Number(value);
    });

    return { x, y, width, height };
}
