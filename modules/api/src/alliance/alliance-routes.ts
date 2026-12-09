import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ColonyParams, NameSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const CreateAllianceRequest = z.object({ name: NameSchema });

const JoinAllianceRequest = z.object({ allianceId: z.uuid() });

const KickMemberRequest = z.object({ colonyId: z.uuid() });

const AllianceParams = z.object({ allianceId: z.uuid() });

export function registerAllianceRoutes({ app, services, callers }: RouteContext) {
    const alliances = services.alliances;

    app.get("/colonies/:colonyId/alliance", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);

        return alliances.getMembership(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/alliance", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { name } = CreateAllianceRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await alliances.createAlliance(accountId, colonyId, name));
    });

    app.post("/colonies/:colonyId/alliance/join", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { allianceId } = JoinAllianceRequest.parse(request.body);

        return alliances.joinAlliance(await callers.accountIdOf(request), colonyId, allianceId);
    });

    app.post("/colonies/:colonyId/alliance/leave", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);

        return alliances.leaveAlliance(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/alliance/kick", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { colonyId: memberColonyId } = KickMemberRequest.parse(request.body);

        return alliances.kickMember(await callers.accountIdOf(request), colonyId, memberColonyId);
    });

    app.get("/alliances/:allianceId", async (request) => {
        await callers.accountIdOf(request);
        const { allianceId } = AllianceParams.parse(request.params);

        return alliances.getAlliance(allianceId);
    });
}
