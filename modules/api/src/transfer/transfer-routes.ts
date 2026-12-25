import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { BaseParams, CursorTimeSchema, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const SendTransferRequest = z.object({
    toBaseId: UuidSchema,
    resources: z.record(z.string(), z.number()),
});

const ListTransfersRequest = z.object({
    after: z
        .string()
        .transform((cursor) => cursor.split("/"))
        .pipe(z.tuple([CursorTimeSchema, UuidSchema]))
        .optional(),
});

export function registerTransferRoutes({ app, callers, services }: RouteContext) {
    app.post("/bases/:baseId/transfers", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { toBaseId, resources } = SendTransferRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);
        return reply
            .status(StatusCodes.CREATED)
            .send(await services.transfers.send(accountId, baseId, toBaseId, resources));
    });

    app.get("/bases/:baseId/transfers", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { after } = ListTransfersRequest.parse(request.query);
        const accountId = await callers.accountIdOf(request);
        const { transfers, next, intakeLeft } = await services.transfers.list(
            accountId,
            baseId,
            after && { sentAt: after[0], id: after[1] }
        );
        return reply.header("Cache-Control", "no-store").send({
            transfers,
            next: next && `${next.sentAt.toISOString()}/${next.id}`,
            intakeLeft,
        });
    });
}
