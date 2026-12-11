import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ColonyParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** A one-off window's id, or a scheduled window's `<scheduleId>:<startsAt>`. */
export const EventId = z.union([
    z.uuid(),
    z.string().regex(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}:\S+$/i),
]);

const EventParams = ColonyParams.extend({ eventId: EventId });

const LeaderboardParams = z.object({ eventId: EventId });

const LeaderboardQuery = z.object({
    scope: z.enum(["personal", "alliance", "group"]).default("personal"),
});

const ClaimTierRequest = z.object({
    tier: z.number().int().nonnegative(),
    /** `alliance` claims the colony's own copy of an alliance tier. */
    scope: z.enum(["personal", "alliance"]).default("personal"),
});

/** Timed events as players see them. */
export function registerEventRoutes({ app, services, callers }: RouteContext) {
    app.get("/events", async (request) => {
        await callers.accountIdOf(request);

        return { events: await services.events.listEvents() };
    });

    app.get("/events/:eventId/leaderboard", async (request) => {
        await callers.accountIdOf(request);
        const { eventId } = LeaderboardParams.parse(request.params);
        const { scope } = LeaderboardQuery.parse(request.query);

        return services.events.leaderboard(eventId, scope);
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
        const { tier, scope } = ClaimTierRequest.parse(request.body);

        return services.events.claimTier(
            await callers.accountIdOf(request),
            colonyId,
            eventId,
            tier,
            scope
        );
    });
}

const WindowParams = z.object({ windowId: z.uuid() });

const CreateWindowRequest = z.object({
    templateId: z.string().min(1),
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }).optional(),
});

const ScheduleParams = z.object({ scheduleId: z.uuid() });

/** The most seconds a schedule's period or offsets may hold: they are stored as Postgres integers. */
const MAX_SCHEDULE_SECONDS = 2_147_483_647;

const ScheduleSeconds = z.number().int().max(MAX_SCHEDULE_SECONDS);

const CreateScheduleRequest = z.object({
    templateId: z.string().min(1),
    anchorAt: z.iso.datetime({ offset: true }),
    periodSeconds: ScheduleSeconds.positive(),
    slots: z.array(
        z.object({
            offsetSeconds: ScheduleSeconds.nonnegative(),
            templateId: z.string().min(1).optional(),
            durationSeconds: ScheduleSeconds.positive().optional(),
            options: z.array(z.string().min(1)).optional(),
            cutoffSeconds: ScheduleSeconds.nonnegative().optional(),
        })
    ),
    untilAt: z.iso.datetime({ offset: true }).optional(),
});

const SlotParams = ScheduleParams.extend({
    offsetSeconds: z.coerce.number().int().nonnegative().max(MAX_SCHEDULE_SECONDS),
});

const ChooseSlotTemplateRequest = z.object({ templateId: z.string().min(1) });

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

    app.post("/admin/event-schedules", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const body = CreateScheduleRequest.parse(request.body);

        const schedule = await services.events.createSchedule({
            ...body,
            anchorAt: new Date(body.anchorAt),
            untilAt: body.untilAt === undefined ? undefined : new Date(body.untilAt),
        });

        return reply.status(StatusCodes.CREATED).send(schedule);
    });

    app.get("/admin/event-schedules", async (request) => {
        requireAdmin(request.headers.authorization);

        return { schedules: await services.events.listSchedules() };
    });

    app.post("/admin/event-schedules/:scheduleId/stop", async (request) => {
        requireAdmin(request.headers.authorization);
        const { scheduleId } = ScheduleParams.parse(request.params);

        return services.events.stopSchedule(scheduleId);
    });

    app.put("/admin/event-schedules/:scheduleId/slots/:offsetSeconds/choice", async (request) => {
        requireAdmin(request.headers.authorization);
        const { scheduleId, offsetSeconds } = SlotParams.parse(request.params);
        const { templateId } = ChooseSlotTemplateRequest.parse(request.body);

        return services.events.chooseSlotTemplate(scheduleId, offsetSeconds, templateId);
    });

    app.delete("/admin/event-schedules/:scheduleId", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const { scheduleId } = ScheduleParams.parse(request.params);

        await services.events.deleteSchedule(scheduleId);

        return reply.status(StatusCodes.NO_CONTENT).send();
    });
}
