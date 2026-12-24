import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { BaseParams, CursorTimeSchema, TimeSchema, WorldIdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** A one-off window's id, or a scheduled window's `<scheduleId>:<startsAt>`. */
export const EventId = z.union([
    z.uuid(),
    z.string().regex(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}:\S+$/i),
]);

const EventParams = BaseParams.extend({ eventId: EventId });

/** Which world's windows to list; left out for those of every world. */
const EventsQuery = z.object({ worldId: WorldIdSchema.optional() });

const LeaderboardParams = z.object({ eventId: EventId });

/**
 * The `next` of a leaderboard page, `<points>/<reachedAt or nothing>/<id>`. The id may hold any
 * character but the one Postgres can't store.
 */
const RankingCursor = z
    .string()
    .regex(/^\d{1,15}\/[^/]*\/[^\0]+$/)
    .transform((cursor) => {
        const [points, reachedAt, ...id] = cursor.split("/");
        return { points: Number(points), reachedAt: reachedAt || null, id: id.join("/") };
    })
    .pipe(
        z.object({
            points: z.number(),
            reachedAt: CursorTimeSchema.nullable(),
            id: z.string(),
        })
    );

/** Bases and alliances are ranked in their own world, so these need one; the worlds together. */
const LeaderboardQuery = z
    .object({
        scope: z.enum(["personal", "alliance", "world"]).default("personal"),
        worldId: z.uuid().optional(),
        after: RankingCursor.optional(),
        baseId: z.uuid().optional(),
    })
    .transform(({ scope, worldId, ...page }, context) => {
        if (scope === "world") {
            return { ...page, scope };
        }
        if (worldId === undefined) {
            context.addIssue({
                code: "custom",
                path: ["worldId"],
                message: `required for the ${scope} scope: each world has a ranking of its own`,
            });
            return z.NEVER;
        }

        return { ...page, scope, worldId };
    });

const ClaimTierRequest = z.object({
    tier: z.number().int().nonnegative(),
    /** `alliance` claims the base's own copy of an alliance tier. */
    scope: z.enum(["personal", "alliance"]).default("personal"),
});

/** Timed events as players see them. */
export function registerEventRoutes({ app, services, callers }: RouteContext) {
    app.get("/events", async (request) => {
        await callers.accountIdOf(request);

        const { worldId } = EventsQuery.parse(request.query);

        return { events: await services.events.listEvents(worldId) };
    });

    app.get("/events/:eventId/leaderboard", async (request) => {
        const accountId = await callers.accountIdOf(request);
        const { eventId } = LeaderboardParams.parse(request.params);

        return services.events.leaderboard(
            accountId,
            eventId,
            LeaderboardQuery.parse(request.query)
        );
    });

    app.get("/bases/:baseId/events", async (request) => {
        const { baseId } = BaseParams.parse(request.params);

        return {
            events: await services.events.getBaseEvents(await callers.accountIdOf(request), baseId),
        };
    });

    app.post("/bases/:baseId/events/:eventId/claim", async (request) => {
        const { baseId, eventId } = EventParams.parse(request.params);
        const { tier, scope } = ClaimTierRequest.parse(request.body);

        return services.events.claimTier(
            await callers.accountIdOf(request),
            baseId,
            eventId,
            tier,
            scope
        );
    });
}

/** Which worlds a window or schedule is for; null or left out for every world. */
const WorldIds = z.array(WorldIdSchema).nullable().optional();

const WindowParams = z.object({ windowId: z.uuid() });

const CreateWindowRequest = z.object({
    templateId: z.string().min(1),
    startsAt: TimeSchema,
    endsAt: TimeSchema.optional(),
    worldIds: WorldIds,
});

const ScheduleParams = z.object({ scheduleId: z.uuid() });

/** The most seconds a schedule's period or offsets may hold: they are stored as Postgres integers. */
const MAX_SCHEDULE_SECONDS = 2_147_483_647;

const ScheduleSeconds = z.number().int().max(MAX_SCHEDULE_SECONDS);

const CreateScheduleRequest = z.object({
    templateId: z.string().min(1),
    anchorAt: TimeSchema,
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
    untilAt: TimeSchema.optional(),
    worldIds: WorldIds,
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

        const window = await services.events.createWindow(body);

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

        const schedule = await services.events.createSchedule(body);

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
