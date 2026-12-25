import { z } from "zod";

import { BaseParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const CommanderParams = BaseParams.extend({ commanderId: IdSchema });

/** The star to pay for, so that a double tap doesn't pay for the one after it too. */
const AddStarRequest = z.object({ star: z.number().int().positive() });

export function registerCommanderRoutes({ app, services, callers }: RouteContext) {
    app.post("/bases/:baseId/commanders/:commanderId/synthesize", async (request) => {
        const { baseId, commanderId } = CommanderParams.parse(request.params);

        return services.commanders.synthesize(
            await callers.accountIdOf(request),
            baseId,
            commanderId
        );
    });

    app.post("/bases/:baseId/commanders/:commanderId/stars", async (request) => {
        const { baseId, commanderId } = CommanderParams.parse(request.params);
        const { star } = AddStarRequest.parse(request.body);

        return services.commanders.addStar(
            await callers.accountIdOf(request),
            baseId,
            commanderId,
            star
        );
    });
}
