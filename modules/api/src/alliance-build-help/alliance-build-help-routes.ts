import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { BaseParams, IdSchema, SlotSchema, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const BuildHelpRequestBody = z.object({
    buildingId: IdSchema,
    slot: SlotSchema.optional(),
    targetLevel: z.int().positive(),
});
const BuildHelpParams = BaseParams.extend({ requestId: UuidSchema });

export function registerAllianceBuildHelpRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/alliance/build-help", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const accountId = await callers.accountIdOf(request);

        return reply
            .header("Cache-Control", "no-store")
            .send(await services.allianceBuildHelp.list(accountId, baseId));
    });

    app.post("/bases/:baseId/alliance/build-help", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const target = BuildHelpRequestBody.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await services.allianceBuildHelp.request(accountId, baseId, target));
    });

    app.post("/bases/:baseId/alliance/build-help/:requestId/help", async (request, reply) => {
        const { baseId, requestId } = BuildHelpParams.parse(request.params);
        const accountId = await callers.accountIdOf(request);
        await services.allianceBuildHelp.help(accountId, baseId, requestId);

        return reply.status(StatusCodes.NO_CONTENT).send();
    });
}
