import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ArmySchema, BaseParams, IdSchema, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const RallyDeploymentRequest = z.object({
    waitSeconds: z.number().int(),
    army: ArmySchema,
});
const StartRallyRequest = z.union([
    RallyDeploymentRequest.extend({ spawnId: IdSchema, baseId: z.never().optional() }),
    RallyDeploymentRequest.extend({ baseId: UuidSchema, spawnId: z.never().optional() }),
]);
const JoinRallyRequest = z.object({ army: ArmySchema });
const RallyParams = BaseParams.extend({ rallyId: UuidSchema });

export function registerRallyRoutes({ app, callers, services }: RouteContext) {
    app.get("/bases/:baseId/rallies", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        return services.rallies.list(await callers.accountIdOf(request), baseId);
    });

    app.post("/bases/:baseId/rallies", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const {
            army,
            waitSeconds,
            spawnId,
            baseId: targetId,
        } = StartRallyRequest.parse(request.body);
        const target =
            targetId === undefined ? { spawnId, waitSeconds } : { baseId: targetId, waitSeconds };
        const base = await services.rallies.start(
            await callers.accountIdOf(request),
            baseId,
            target,
            army
        );

        return reply.status(StatusCodes.CREATED).send(base);
    });

    app.post("/bases/:baseId/rallies/:rallyId/join", async (request, reply) => {
        const { baseId, rallyId } = RallyParams.parse(request.params);
        const { army } = JoinRallyRequest.parse(request.body);
        const base = await services.rallies.join(
            await callers.accountIdOf(request),
            baseId,
            rallyId,
            army
        );

        return reply.status(StatusCodes.CREATED).send(base);
    });

    app.post("/bases/:baseId/rallies/:rallyId/recall", async (request) => {
        const { baseId, rallyId } = RallyParams.parse(request.params);
        return services.rallies.recall(await callers.accountIdOf(request), baseId, rallyId);
    });
}
