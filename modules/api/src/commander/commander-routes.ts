import { BaseParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const CommanderParams = BaseParams.extend({ commanderId: IdSchema });

export function registerCommanderRoutes({ app, services, callers }: RouteContext) {
    app.post("/bases/:baseId/commanders/:commanderId/synthesize", async (request) => {
        const { baseId, commanderId } = CommanderParams.parse(request.params);

        return services.commanders.synthesize(
            await callers.accountIdOf(request),
            baseId,
            commanderId
        );
    });
}
