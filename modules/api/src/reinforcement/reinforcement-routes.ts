import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ArmySchema, ColonyParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const SendReinforcementRequest = z.object({ colonyId: z.uuid(), army: ArmySchema });
const ReinforcementParams = ColonyParams.extend({ reinforcementId: z.uuid() });

export function registerReinforcementRoutes({ app, callers, services }: RouteContext) {
    app.post("/colonies/:colonyId/reinforcements", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { colonyId: hostId, army } = SendReinforcementRequest.parse(request.body);
        const colony = await services.reinforcements.send(
            await callers.accountIdOf(request),
            colonyId,
            hostId,
            army
        );

        return reply.status(StatusCodes.CREATED).send(colony);
    });

    app.post("/colonies/:colonyId/reinforcements/:reinforcementId/recall", async (request) => {
        const { colonyId, reinforcementId } = ReinforcementParams.parse(request.params);
        return services.reinforcements.recall(
            await callers.accountIdOf(request),
            colonyId,
            reinforcementId
        );
    });
}
