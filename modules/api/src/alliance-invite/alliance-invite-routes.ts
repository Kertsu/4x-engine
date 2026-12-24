import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { BaseParams, CursorTimeSchema, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const ListInvitesRequest = z.object({
    after: z
        .string()
        .transform((cursor) => cursor.split("/"))
        .pipe(z.tuple([CursorTimeSchema, UuidSchema]))
        .transform(([invitedAt, id]) => ({ invitedAt, id }))
        .optional(),
});

const SendInviteRequest = z.object({ baseId: UuidSchema, rankId: z.string().optional() });

const RevokeInviteRequest = z.object({ baseId: UuidSchema });

const AnswerInviteRequest = z.object({ allianceId: UuidSchema });

export function registerAllianceInviteRoutes({ app, services, callers }: RouteContext) {
    const invites = services.allianceInvites;

    app.get("/bases/:baseId/alliance/invites", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { after } = ListInvitesRequest.parse(request.query);

        return invites.listInvites(await callers.accountIdOf(request), baseId, after);
    });

    app.post("/bases/:baseId/alliance/invites/accept", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { allianceId } = AnswerInviteRequest.parse(request.body);

        return invites.acceptInvite(await callers.accountIdOf(request), baseId, allianceId);
    });

    app.post("/bases/:baseId/alliance/invites/decline", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { allianceId } = AnswerInviteRequest.parse(request.body);
        await invites.declineInvite(await callers.accountIdOf(request), baseId, allianceId);

        return reply.status(StatusCodes.NO_CONTENT).send();
    });

    app.get("/bases/:baseId/alliance/sent-invites", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { after } = ListInvitesRequest.parse(request.query);

        return invites.listSentInvites(await callers.accountIdOf(request), baseId, after);
    });

    app.post("/bases/:baseId/alliance/sent-invites", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const target = SendInviteRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await invites.sendInvite(accountId, baseId, target));
    });

    app.post("/bases/:baseId/alliance/sent-invites/revoke", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { baseId: invitedBaseId } = RevokeInviteRequest.parse(request.body);
        await invites.revokeInvite(await callers.accountIdOf(request), baseId, invitedBaseId);

        return reply.status(StatusCodes.NO_CONTENT).send();
    });
}
