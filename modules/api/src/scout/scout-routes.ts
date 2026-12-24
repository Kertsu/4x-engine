import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { BaseParams, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const SendScoutRequest = z.object({ baseId: UuidSchema });
const ScoutParams = BaseParams.extend({ scoutId: UuidSchema });

export function registerScoutRoutes({ app, callers, services }: RouteContext) {
    app.post("/bases/:baseId/scouts", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { baseId: targetId } = SendScoutRequest.parse(request.body);
        const base = await services.scouts.send(
            await callers.accountIdOf(request),
            baseId,
            targetId
        );
        return reply.status(StatusCodes.CREATED).send(base);
    });

    app.get("/bases/:baseId/scouts", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const outgoing = await services.scouts.list(await callers.accountIdOf(request), baseId);
        return reply.header("Cache-Control", "no-store").send(outgoing);
    });

    app.post("/bases/:baseId/scouts/:scoutId/recall", async (request) => {
        const { baseId, scoutId } = ScoutParams.parse(request.params);
        return services.scouts.recall(await callers.accountIdOf(request), baseId, scoutId);
    });
}
