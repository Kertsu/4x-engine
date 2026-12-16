import type { RouteContext } from "../shared/route-context.js";

export function registerGameTimeRoutes({ app, services, callers }: RouteContext) {
    app.get("/time", async (request) => {
        await callers.accountIdOf(request);

        return services.gameTime.getTime();
    });
}
