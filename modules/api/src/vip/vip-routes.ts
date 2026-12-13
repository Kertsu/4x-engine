import { ColonyParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

export function registerVipRoutes({ app, services, callers }: RouteContext) {
    app.get("/colonies/:colonyId/vip", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        return services.vip.getVip(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/vip/daily", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        return services.vip.claimDaily(await callers.accountIdOf(request), colonyId);
    });
}
