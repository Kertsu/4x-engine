import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ArmySchema, ColonyParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** A march goes to a spawn, gathers at a node or attacks a colony. */
const StartMarchRequest = z.union([
    z.object({ spawnId: IdSchema, army: ArmySchema }),
    z.object({ nodeId: IdSchema, army: ArmySchema }),
    z.object({ colonyId: z.uuid(), army: ArmySchema }),
]);

const MarchParams = ColonyParams.extend({ marchId: IdSchema });

export function registerMarchRoutes({ app, services, callers }: RouteContext) {
    app.post("/colonies/:colonyId/marches", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { army, ...target } = StartMarchRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await services.marches.startMarch(accountId, colonyId, target, army));
    });

    // Only a walking recall is exposed; an instant one is core's hook for a future teleport.
    app.post("/colonies/:colonyId/marches/:marchId/recall", async (request) => {
        const { colonyId, marchId } = MarchParams.parse(request.params);

        return services.marches.recallMarch(await callers.accountIdOf(request), colonyId, marchId);
    });
}
