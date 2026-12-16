import { BaseParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

export function registerVipRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/vip", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        return services.vip.getVip(await callers.accountIdOf(request), baseId);
    });

    app.post("/bases/:baseId/vip/daily", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        return services.vip.claimDaily(await callers.accountIdOf(request), baseId);
    });
}
