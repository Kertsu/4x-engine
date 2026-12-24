import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import {
    ArmySchema,
    BaseParams,
    IdSchema,
    UuidOrTextSchema,
    UuidSchema,
} from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** A march goes to a spawn, gathers at a node or attacks a base. */
const StartMarchRequest = z.union([
    z.object({ spawnId: IdSchema, army: ArmySchema }),
    z.object({ nodeId: IdSchema, army: ArmySchema }),
    z.object({ baseId: UuidSchema, army: ArmySchema }),
]);

const MarchParams = BaseParams.extend({ marchId: UuidOrTextSchema });

export function registerMarchRoutes({ app, services, callers }: RouteContext) {
    app.post("/bases/:baseId/marches", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { army, ...target } = StartMarchRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await services.marches.startMarch(accountId, baseId, target, army));
    });

    // Only a walking recall is exposed; an instant one is core's hook for a future teleport.
    app.post("/bases/:baseId/marches/:marchId/recall", async (request) => {
        const { baseId, marchId } = MarchParams.parse(request.params);

        return services.marches.recallMarch(await callers.accountIdOf(request), baseId, marchId);
    });
}
