import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { EventId } from "../event/event-routes.js";
import { ColonyParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** The longest group id an operator may give. */
const MAX_GROUP_ID_LENGTH = 100;

const GroupId = z.string().min(1).max(MAX_GROUP_ID_LENGTH);

const MatchParams = z.object({ matchId: z.uuid() });

const SeasonParams = z.object({ seasonId: z.uuid() });

/** Matches as players see them. */
export function registerGroupRoutes({ app, services, callers }: RouteContext) {
    app.get("/matches/:matchId", async (request) => {
        await callers.accountIdOf(request);
        const { matchId } = MatchParams.parse(request.params);

        return services.groups.matchStandings(matchId);
    });

    app.get("/seasons/:seasonId", async (request) => {
        await callers.accountIdOf(request);
        const { seasonId } = SeasonParams.parse(request.params);

        return services.groups.seasonStandings(seasonId);
    });
}

const AssignGroupRequest = z.object({ groupId: GroupId.nullable() });

const CreateMatchRequest = z.object({
    formatId: z.string().min(1),
    groupIds: z.array(GroupId),
    windowIds: z.array(EventId),
});

const CreateSeasonRequest = z.object({
    tiers: z.array(z.array(GroupId)),
    promote: z.number().int().nonnegative(),
    demote: z.number().int().nonnegative(),
    matchIds: z.array(z.uuid()),
    phases: z.array(
        z.object({
            name: z.string().min(1),
            startsAt: z.iso.datetime({ offset: true }),
            endsAt: z.iso.datetime({ offset: true }),
            ranked: z.boolean(),
        })
    ),
});

/** Groups, matches and seasons, for operators only: they check a token of their own, not an account. */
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

    app.post("/admin/seasons", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const body = CreateSeasonRequest.parse(request.body);

        const season = await services.groups.createSeason({
            ...body,
            phases: body.phases.map((phase) => ({
                ...phase,
                startsAt: new Date(phase.startsAt),
                endsAt: new Date(phase.endsAt),
            })),
        });

        return reply.status(StatusCodes.CREATED).send(season);
    });

    app.get("/admin/seasons", async (request) => {
        requireAdmin(request.headers.authorization);

        return { seasons: await services.groups.listSeasons() };
    });

    app.post("/admin/seasons/:seasonId/close", async (request) => {
        requireAdmin(request.headers.authorization);
        const { seasonId } = SeasonParams.parse(request.params);

        return services.groups.closeSeason(seasonId);
    });
}
