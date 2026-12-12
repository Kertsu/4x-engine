import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ColonyParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const SendScoutRequest = z.object({ colonyId: z.uuid() });
const ScoutParams = ColonyParams.extend({ scoutId: z.uuid() });

export function registerScoutRoutes({ app, callers, services }: RouteContext) {
    app.post("/colonies/:colonyId/scouts", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { colonyId: targetId } = SendScoutRequest.parse(request.body);
        const colony = await services.scouts.send(
            await callers.accountIdOf(request),
            colonyId,
            targetId
        );
        return reply.status(StatusCodes.CREATED).send(colony);
    });

    app.get("/colonies/:colonyId/scouts", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const outgoing = await services.scouts.list(await callers.accountIdOf(request), colonyId);
        return reply.header("Cache-Control", "no-store").send(outgoing);
    });

    app.post("/colonies/:colonyId/scouts/:scoutId/recall", async (request) => {
        const { colonyId, scoutId } = ScoutParams.parse(request.params);
        return services.scouts.recall(await callers.accountIdOf(request), colonyId, scoutId);
    });
}
