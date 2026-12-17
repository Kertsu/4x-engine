import { z } from "zod";

import type { RouteContext } from "../shared/route-context.js";

const MapQuery = z.object({ worldId: z.uuid() });

export function registerMapRoutes({ app, services, callers }: RouteContext) {
    app.get("/map", async (request) => {
        await callers.accountIdOf(request);
        const { worldId } = MapQuery.parse(request.query);

        return services.map.getMap(worldId);
    });
}
