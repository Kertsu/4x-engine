import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { EventId } from "../event/event-routes.js";
import { BaseParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** The longest world id an operator may give. */
const MAX_WORLD_ID_LENGTH = 100;

const WorldId = z.string().min(1).max(MAX_WORLD_ID_LENGTH);

const MatchParams = z.object({ matchId: z.uuid() });

const SeasonParams = z.object({ seasonId: z.uuid() });

/** Matches as players see them. */
export function registerWorldRoutes({ app, services, callers }: RouteContext) {
    app.get("/matches/:matchId", async (request) => {
        await callers.accountIdOf(request);
        const { matchId } = MatchParams.parse(request.params);

        return services.worlds.matchStandings(matchId);
    });

    app.get("/seasons/:seasonId", async (request) => {
        await callers.accountIdOf(request);
        const { seasonId } = SeasonParams.parse(request.params);

        return services.worlds.seasonStandings(seasonId);
    });
}

const AssignWorldRequest = z.object({ worldId: WorldId.nullable() });

const CreateMatchRequest = z.object({
    formatId: z.string().min(1),
    worldIds: z.array(WorldId),
    windowIds: z.array(EventId),
});

const CreateSeasonRequest = z.object({
    tiers: z.array(z.array(WorldId)),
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

/** Worlds, matches and seasons, for operators only: they check a token of their own, not an account. */
export function registerWorldAdminRoutes(
    { app, services }: RouteContext,
    requireAdmin: (authorization: string | undefined) => void
) {
    app.put("/admin/bases/:baseId/world", async (request) => {
        requireAdmin(request.headers.authorization);
        const { baseId } = BaseParams.parse(request.params);
        const { worldId } = AssignWorldRequest.parse(request.body);

        return services.worlds.assignWorld(baseId, worldId);
    });

    app.post("/admin/matches", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const body = CreateMatchRequest.parse(request.body);

        return reply.status(StatusCodes.CREATED).send(await services.worlds.createMatch(body));
    });

    app.get("/admin/matches", async (request) => {
        requireAdmin(request.headers.authorization);

        return { matches: await services.worlds.listMatches() };
    });

    app.post("/admin/seasons", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const body = CreateSeasonRequest.parse(request.body);

        const season = await services.worlds.createSeason({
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

        return { seasons: await services.worlds.listSeasons() };
    });

    app.post("/admin/seasons/:seasonId/close", async (request) => {
        requireAdmin(request.headers.authorization);
        const { seasonId } = SeasonParams.parse(request.params);

        return services.worlds.closeSeason(seasonId);
    });
}
