import type { RouteContext } from "../shared/route-context.js";

export function registerMapRoutes({ app, services, callers }: RouteContext) {
    app.get("/map", async (request) => {
        await callers.accountIdOf(request);

        return services.map.getMap();
    });
}
