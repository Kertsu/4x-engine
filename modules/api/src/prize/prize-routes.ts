import { z } from "zod";

import { BaseParams, CursorTimeSchema, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const PrizeParams = BaseParams.extend({ prizeId: UuidSchema });

/** The `next` of a page of prizes: `<createdAt ISO>/<id>` of the last prize on the page before. */
const PrizeCursor = z
    .string()
    .regex(/^[^/]+\/[^/]+$/)
    .transform((cursor) => {
        const [createdAt, id] = cursor.split("/");
        return { createdAt, id };
    })
    .pipe(
        z.object({
            createdAt: CursorTimeSchema,
            id: UuidSchema,
        })
    );

const PrizesQuery = z.object({ after: PrizeCursor.optional() });

const ClaimAllRequest = z.object({ all: z.literal(true) });

/** Prizes a player's base won and collects, such as a place in an event ranking. */
export function registerPrizeRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/prizes", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { after } = PrizesQuery.parse(request.query);

        return services.prizes.listPrizes(await callers.accountIdOf(request), baseId, after);
    });

    app.post("/bases/:baseId/prizes/:prizeId/claim", async (request) => {
        const { baseId, prizeId } = PrizeParams.parse(request.params);

        return services.prizes.claimPrize(await callers.accountIdOf(request), baseId, prizeId);
    });

    app.post("/bases/:baseId/prizes/claim", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        ClaimAllRequest.parse(request.body);

        return services.prizes.claimAll(await callers.accountIdOf(request), baseId);
    });
}
