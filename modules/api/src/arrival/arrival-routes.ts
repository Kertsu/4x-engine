import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { CursorTimeSchema, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** The largest rank a cursor may name: the largest `smallint`, which ranks are saved as. */
const MAX_RANK = 32_767;

/** The `next` of a page of arrivals: `<dueAt ISO>/<rank>/<id>` of the last one on the page before. */
const ArrivalCursor = z
    .string()
    .regex(/^[^/]+\/[^/]+\/[^/]+$/)
    .transform((cursor) => {
        const [dueAt, rank, id] = cursor.split("/");
        return { dueAt, rank, id };
    })
    .pipe(
        z.object({
            dueAt: CursorTimeSchema,
            rank: z
                .string()
                .regex(/^\d{1,5}$/)
                .transform(Number)
                .pipe(z.number().max(MAX_RANK)),
            id: UuidSchema,
        })
    );

const ArrivalsQuery = z.object({
    failed: z
        .enum(["true", "false"])
        .default("false")
        .transform((failed) => failed === "true"),
    after: ArrivalCursor.optional(),
});

const ArrivalParams = z.object({ arrivalId: UuidSchema });

/**
 * The scheduled arrivals, for operators only: they check a token of their own, not an account.
 * See docs/arrivals.md, "What an operator does".
 */
export function registerArrivalAdminRoutes(
    { app, services }: RouteContext,
    requireAdmin: (authorization: string | undefined) => void
) {
    app.get("/admin/arrivals", async (request) => {
        requireAdmin(request.headers.authorization);
        const { failed, after } = ArrivalsQuery.parse(request.query);

        return services.arrivals.list({ failed, after: after ?? null });
    });

    app.post("/admin/arrivals/:arrivalId/cancel", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const { arrivalId } = ArrivalParams.parse(request.params);

        await services.arrivals.cancel(arrivalId);
        request.log.warn({ arrivalId }, "an operator ended an arrival safely");
        return reply.status(StatusCodes.NO_CONTENT).send();
    });
}
