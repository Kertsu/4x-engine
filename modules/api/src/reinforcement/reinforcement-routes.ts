import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ArmySchema, BaseParams, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const SendReinforcementRequest = z.object({ baseId: UuidSchema, army: ArmySchema });
const ReinforcementParams = BaseParams.extend({ reinforcementId: UuidSchema });

export function registerReinforcementRoutes({ app, callers, services }: RouteContext) {
    app.post("/bases/:baseId/reinforcements", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { baseId: hostId, army } = SendReinforcementRequest.parse(request.body);
        const base = await services.reinforcements.send(
            await callers.accountIdOf(request),
            baseId,
            hostId,
            army
        );

        return reply.status(StatusCodes.CREATED).send(base);
    });

    app.post("/bases/:baseId/reinforcements/:reinforcementId/recall", async (request) => {
        const { baseId, reinforcementId } = ReinforcementParams.parse(request.params);
        return services.reinforcements.recall(
            await callers.accountIdOf(request),
            baseId,
            reinforcementId
        );
    });
}
