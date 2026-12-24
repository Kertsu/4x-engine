import { toAllianceAnnouncementCursor } from "@4x-engine/application";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { BaseParams, CursorTimeSchema, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const ListAnnouncementsRequest = z.object({
    after: z
        .string()
        .transform((cursor) => cursor.split("/"))
        .pipe(z.tuple([CursorTimeSchema, UuidSchema]))
        .optional(),
});

const PostAnnouncementRequest = z.object({ text: z.string() });

export function registerAllianceAnnouncementRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/alliance/announcements", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { after } = ListAnnouncementsRequest.parse(request.query);
        const accountId = await callers.accountIdOf(request);
        const { announcements, next } = await services.allianceAnnouncements.listAnnouncements(
            accountId,
            baseId,
            after && { postedAt: after[0], id: after[1] }
        );

        return reply.header("Cache-Control", "no-store").send({
            announcements,
            next: next && toAllianceAnnouncementCursor(next),
        });
    });

    app.post("/bases/:baseId/alliance/announcements", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { text } = PostAnnouncementRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await services.allianceAnnouncements.postAnnouncement(accountId, baseId, text));
    });
}
