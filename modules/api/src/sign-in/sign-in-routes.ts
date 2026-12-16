import { BaseParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

export function registerSignInRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/sign-in", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        return services.signIn.getStatus(await callers.accountIdOf(request), baseId);
    });

    app.post("/bases/:baseId/sign-in", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        return services.signIn.claim(await callers.accountIdOf(request), baseId);
    });
}
