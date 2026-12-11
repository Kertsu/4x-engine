import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ColonyParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const BuildHelpRequestBody = z.object({ buildingId: IdSchema, targetLevel: z.int().positive() });
const BuildHelpParams = ColonyParams.extend({ requestId: z.uuid().toLowerCase() });

export function registerAllianceBuildHelpRoutes({ app, services, callers }: RouteContext) {
    app.get("/colonies/:colonyId/alliance/build-help", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const accountId = await callers.accountIdOf(request);

        return reply
            .header("Cache-Control", "no-store")
            .send(await services.allianceBuildHelp.list(accountId, colonyId));
    });

    app.post("/colonies/:colonyId/alliance/build-help", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const target = BuildHelpRequestBody.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await services.allianceBuildHelp.request(accountId, colonyId, target));
    });

    app.post("/colonies/:colonyId/alliance/build-help/:requestId/help", async (request, reply) => {
        const { colonyId, requestId } = BuildHelpParams.parse(request.params);
        const accountId = await callers.accountIdOf(request);
        await services.allianceBuildHelp.help(accountId, colonyId, requestId);

        return reply.status(StatusCodes.NO_CONTENT).send();
    });
}
