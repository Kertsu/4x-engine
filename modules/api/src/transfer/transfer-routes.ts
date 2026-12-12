import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ColonyParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const SendTransferRequest = z.object({
    toColonyId: z.uuid(),
    resources: z.record(z.string(), z.number()),
});

const ListTransfersRequest = z.object({
    after: z
        .string()
        .transform((cursor) => cursor.split("/"))
        .pipe(z.tuple([z.iso.datetime(), z.uuid()]))
        .optional(),
});

export function registerTransferRoutes({ app, callers, services }: RouteContext) {
    app.post("/colonies/:colonyId/transfers", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { toColonyId, resources } = SendTransferRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);
        return reply
            .status(StatusCodes.CREATED)
            .send(await services.transfers.send(accountId, colonyId, toColonyId, resources));
    });

    app.get("/colonies/:colonyId/transfers", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { after } = ListTransfersRequest.parse(request.query);
        const accountId = await callers.accountIdOf(request);
        const { transfers, next } = await services.transfers.list(
            accountId,
            colonyId,
            after && { sentAt: new Date(after[0]), id: after[1] }
        );
        return reply.header("Cache-Control", "no-store").send({
            transfers,
            next: next && `${next.sentAt.toISOString()}/${next.id}`,
        });
    });
}
