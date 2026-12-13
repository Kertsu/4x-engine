import { ColonyParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

export function registerSignInRoutes({ app, services, callers }: RouteContext) {
    app.get("/colonies/:colonyId/sign-in", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        return services.signIn.getStatus(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/sign-in", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        return services.signIn.claim(await callers.accountIdOf(request), colonyId);
    });
}
