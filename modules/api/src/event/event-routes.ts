import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ColonyParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const EventParams = ColonyParams.extend({ eventId: z.uuid() });

const ClaimTierRequest = z.object({ tier: z.number().int().nonnegative() });

/** Timed events as players see them. */
export function registerEventRoutes({ app, services, callers }: RouteContext) {
    app.get("/events", async (request) => {
        await callers.accountIdOf(request);

        return { events: await services.events.listEvents() };
    });

    app.get("/colonies/:colonyId/events", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);

        return {
            events: await services.events.getColonyEvents(
                await callers.accountIdOf(request),
                colonyId
            ),
        };
    });

    app.post("/colonies/:colonyId/events/:eventId/claim", async (request) => {
        const { colonyId, eventId } = EventParams.parse(request.params);
        const { tier } = ClaimTierRequest.parse(request.body);

        return services.events.claimTier(
            await callers.accountIdOf(request),
            colonyId,
            eventId,
            tier
        );
    });
}

const WindowParams = z.object({ windowId: z.uuid() });

const CreateWindowRequest = z.object({
    templateId: z.string().min(1),
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }).optional(),
});

/** The event schedule, for operators only: they check a token of their own, not an account. */
export function registerEventAdminRoutes(
    { app, services }: RouteContext,
    requireAdmin: (authorization: string | undefined) => void
) {
    app.post("/admin/event-windows", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const body = CreateWindowRequest.parse(request.body);

        const window = await services.events.createWindow({
            templateId: body.templateId,
            startsAt: new Date(body.startsAt),
            endsAt: body.endsAt === undefined ? undefined : new Date(body.endsAt),
        });

        return reply.status(StatusCodes.CREATED).send(window);
    });

    app.get("/admin/event-windows", async (request) => {
        requireAdmin(request.headers.authorization);

        return { windows: await services.events.listWindows() };
    });

    app.delete("/admin/event-windows/:windowId", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const { windowId } = WindowParams.parse(request.params);

        await services.events.deleteWindow(windowId);

        return reply.status(StatusCodes.NO_CONTENT).send();
    });
}
