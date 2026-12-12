import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ArmySchema, ColonyParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const RallyDeploymentRequest = z.object({
    waitSeconds: z.number().int(),
    army: ArmySchema,
});
const StartRallyRequest = z.union([
    RallyDeploymentRequest.extend({ spawnId: IdSchema, colonyId: z.never().optional() }),
    RallyDeploymentRequest.extend({ colonyId: z.uuid(), spawnId: z.never().optional() }),
]);
const JoinRallyRequest = z.object({ army: ArmySchema });
const RallyParams = ColonyParams.extend({ rallyId: z.uuid() });

export function registerRallyRoutes({ app, callers, services }: RouteContext) {
    app.get("/colonies/:colonyId/rallies", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        return services.rallies.list(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/rallies", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const {
            army,
            waitSeconds,
            spawnId,
            colonyId: targetId,
        } = StartRallyRequest.parse(request.body);
        const target =
            targetId === undefined ? { spawnId, waitSeconds } : { colonyId: targetId, waitSeconds };
        const colony = await services.rallies.start(
            await callers.accountIdOf(request),
            colonyId,
            target,
            army
        );

        return reply.status(StatusCodes.CREATED).send(colony);
    });

    app.post("/colonies/:colonyId/rallies/:rallyId/join", async (request, reply) => {
        const { colonyId, rallyId } = RallyParams.parse(request.params);
        const { army } = JoinRallyRequest.parse(request.body);
        const colony = await services.rallies.join(
            await callers.accountIdOf(request),
            colonyId,
            rallyId,
            army
        );

        return reply.status(StatusCodes.CREATED).send(colony);
    });

    app.post("/colonies/:colonyId/rallies/:rallyId/recall", async (request) => {
        const { colonyId, rallyId } = RallyParams.parse(request.params);
        return services.rallies.recall(await callers.accountIdOf(request), colonyId, rallyId);
    });
}
