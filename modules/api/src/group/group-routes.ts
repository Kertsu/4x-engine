import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { EventId } from "../event/event-routes.js";
import { ColonyParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** The longest group id an operator may give. */
const MAX_GROUP_ID_LENGTH = 100;

const GroupId = z.string().min(1).max(MAX_GROUP_ID_LENGTH);

const MatchParams = z.object({ matchId: z.uuid() });

/** Matches as players see them. */
export function registerGroupRoutes({ app, services, callers }: RouteContext) {
    app.get("/matches/:matchId", async (request) => {
        await callers.accountIdOf(request);
        const { matchId } = MatchParams.parse(request.params);

        return services.groups.matchStandings(matchId);
    });
}

const AssignGroupRequest = z.object({ groupId: GroupId.nullable() });

const CreateMatchRequest = z.object({
    formatId: z.string().min(1),
    groupIds: z.array(GroupId),
    windowIds: z.array(EventId),
});

/** Groups and matches, for operators only: they check a token of their own, not an account. */
export function registerGroupAdminRoutes(
    { app, services }: RouteContext,
    requireAdmin: (authorization: string | undefined) => void
) {
    app.put("/admin/colonies/:colonyId/group", async (request) => {
        requireAdmin(request.headers.authorization);
        const { colonyId } = ColonyParams.parse(request.params);
        const { groupId } = AssignGroupRequest.parse(request.body);

        return services.groups.assignGroup(colonyId, groupId);
    });

    app.post("/admin/matches", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const body = CreateMatchRequest.parse(request.body);

        return reply.status(StatusCodes.CREATED).send(await services.groups.createMatch(body));
    });

    app.get("/admin/matches", async (request) => {
        requireAdmin(request.headers.authorization);

        return { matches: await services.groups.listMatches() };
    });
}
