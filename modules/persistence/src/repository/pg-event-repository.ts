import type {
    AlliancePoints,
    EventScope,
    EventRepository,
    EventResult,
    EventSchedule,
    EventWindow,
    SlotChoice,
    TimedStanding,
} from "@4x-engine/core";
import { and, asc, eq, gt, inArray, max, ne, sql, sum } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

/** Standings from rows whose points are a SQL sum and reached time a SQL max. */
const summed = (
    rows: Array<{ id: string; points: string | null; reachedAt: Date | null }>
): Array<TimedStanding> =>
    rows.map((row) => ({ id: row.id, points: Number(row.points), reachedAt: row.reachedAt }));

/** Event windows and schedules; colony progress is stored by PgColonyRepository. */
export class PgEventRepository implements EventRepository {
    constructor(private readonly db: Executor) {}

    async insertWindow(window: EventWindow): Promise<void> {
        await this.db.insert(schema.eventWindows).values(window);
    }

    async findWindow(id: string): Promise<EventWindow | null> {
        const [row] = await this.db
            .select()
            .from(schema.eventWindows)
            .where(eq(schema.eventWindows.id, id));

        return row ?? null;
    }

    windows(): Promise<Array<EventWindow>> {
        return this.db
            .select()
            .from(schema.eventWindows)
            .orderBy(asc(schema.eventWindows.startsAt), asc(schema.eventWindows.id));
    }

    windowsEndingAfter(after: Date): Promise<Array<EventWindow>> {
        return this.db
            .select()
            .from(schema.eventWindows)
            .where(gt(schema.eventWindows.endsAt, after))
            .orderBy(asc(schema.eventWindows.startsAt), asc(schema.eventWindows.id));
    }

    async deleteWindow(id: string): Promise<void> {
        await this.db.delete(schema.eventWindows).where(eq(schema.eventWindows.id, id));
    }

    async insertSchedule(schedule: EventSchedule): Promise<void> {
        const { choices: _choices, ...row } = schedule;
        await this.db.insert(schema.eventSchedules).values(row);
    }

    async findSchedule(id: string): Promise<EventSchedule | null> {
        const [row] = await this.db
            .select()
            .from(schema.eventSchedules)
            .where(eq(schema.eventSchedules.id, id));

        return row ? { ...row, choices: (await this.choicesOf([row.id])).get(row.id) ?? [] } : null;
    }

    async schedules(): Promise<Array<EventSchedule>> {
        const rows = await this.db
            .select()
            .from(schema.eventSchedules)
            .orderBy(asc(schema.eventSchedules.anchorAt), asc(schema.eventSchedules.id));

        const choices = await this.choicesOf(rows.map((row) => row.id));

        return rows.map((row) => ({ ...row, choices: choices.get(row.id) ?? [] }));
    }

    async insertChoice(scheduleId: string, choice: SlotChoice): Promise<void> {
        await this.db
            .insert(schema.eventSlotChoices)
            .values({ scheduleId, ...choice })
            .onConflictDoUpdate({
                target: [
                    schema.eventSlotChoices.scheduleId,
                    schema.eventSlotChoices.offsetSeconds,
                    schema.eventSlotChoices.chosenAt,
                ],
                set: { templateId: choice.templateId },
            });
    }

    async updateSchedule(schedule: EventSchedule): Promise<void> {
        await this.db
            .update(schema.eventSchedules)
            .set({ untilAt: schedule.untilAt })
            .where(eq(schema.eventSchedules.id, schedule.id));
    }

    async deleteSchedule(id: string): Promise<void> {
        await this.db.delete(schema.eventSchedules).where(eq(schema.eventSchedules.id, id));
    }

    /** The schedules' choices by schedule id, oldest first. */
    private async choicesOf(scheduleIds: Array<string>): Promise<Map<string, Array<SlotChoice>>> {
        const byScheduleId = new Map<string, Array<SlotChoice>>();
        if (scheduleIds.length === 0) {
            return byScheduleId;
        }

        const rows = await this.db
            .select()
            .from(schema.eventSlotChoices)
            .where(inArray(schema.eventSlotChoices.scheduleId, scheduleIds))
            .orderBy(asc(schema.eventSlotChoices.chosenAt));
        for (const { scheduleId, ...choice } of rows) {
            byScheduleId.set(scheduleId, [...(byScheduleId.get(scheduleId) ?? []), choice]);
        }

        return byScheduleId;
    }

    async alliancePoints(
        allianceIds: Array<string>,
        endedAfter: Date,
        exceptColonyId: string
    ): Promise<Array<AlliancePoints>> {
        if (allianceIds.length === 0) {
            return [];
        }

        const {
            eventAlliancePoints: given,
            eventProgress: progress,
            eventWindows: windows,
        } = schema;
        // A one-off window is in event_windows; a scheduled one only on progress rows.
        const window = {
            id: given.windowId,
            templateId: sql<string>`coalesce(${windows.templateId}, ${progress.windowTemplateId})`,
            startsAt: sql<Date>`coalesce(${windows.startsAt}, ${progress.windowStartsAt})`,
            endsAt: sql<Date>`coalesce(${windows.endsAt}, ${progress.windowEndsAt})`,
            createdAt: sql<Date>`coalesce(${windows.createdAt}, ${progress.windowCreatedAt})`,
        };
        const rows = await this.db
            .select({ ...window, allianceId: given.allianceId, points: sum(given.points) })
            .from(given)
            .innerJoin(
                progress,
                and(eq(progress.colonyId, given.colonyId), eq(progress.windowId, given.windowId))
            )
            .leftJoin(windows, eq(sql`${windows.id}::text`, given.windowId))
            .where(
                and(
                    inArray(given.allianceId, allianceIds),
                    ne(given.colonyId, exceptColonyId),
                    gt(window.endsAt, endedAfter)
                )
            )
            .groupBy(
                given.windowId,
                given.allianceId,
                window.templateId,
                window.startsAt,
                window.endsAt,
                window.createdAt
            );

        return rows.map(({ allianceId, points, ...row }) => ({
            window: {
                ...row,
                startsAt: new Date(row.startsAt),
                endsAt: new Date(row.endsAt),
                createdAt: new Date(row.createdAt),
            },
            allianceId,
            points: Number(points),
        }));
    }

    async standings(windowId: string): Promise<Record<EventScope, Array<TimedStanding>>> {
        const {
            eventProgress: progress,
            eventAlliancePoints: given,
            eventGroupPoints: givenToGroups,
        } = schema;

        const personal = await this.db
            .select({
                id: progress.colonyId,
                points: progress.points,
                reachedAt: progress.reachedAt,
            })
            .from(progress)
            .where(and(eq(progress.windowId, windowId), gt(progress.points, 0)));
        const alliance = await this.db
            .select({
                id: given.allianceId,
                points: sum(given.points),
                reachedAt: max(given.reachedAt),
            })
            .from(given)
            .where(and(eq(given.windowId, windowId), gt(given.points, 0)))
            .groupBy(given.allianceId);
        const group = await this.db
            .select({
                id: givenToGroups.groupId,
                points: sum(givenToGroups.points),
                reachedAt: max(givenToGroups.reachedAt),
            })
            .from(givenToGroups)
            .where(and(eq(givenToGroups.windowId, windowId), gt(givenToGroups.points, 0)))
            .groupBy(givenToGroups.groupId);

        return { personal, alliance: summed(alliance), group: summed(group) };
    }

    async alliancePointsInWindow(
        windowId: string,
        allianceId: string,
        exceptColonyId: string
    ): Promise<number> {
        const given = schema.eventAlliancePoints;
        const [standing] = await this.db
            .select({ points: sum(given.points) })
            .from(given)
            .where(
                and(
                    eq(given.windowId, windowId),
                    eq(given.allianceId, allianceId),
                    ne(given.colonyId, exceptColonyId)
                )
            );
        return Number(standing.points);
    }

    async allianceTierClaimants(windowId: string, allianceId: string): Promise<Array<string>> {
        const claims = schema.eventClaims;
        const rows = await this.db
            .select({ colonyId: claims.colonyId })
            .from(claims)
            .where(and(eq(claims.windowId, windowId), eq(claims.allianceId, allianceId)))
            .groupBy(claims.colonyId);
        return rows.map(({ colonyId }) => colonyId);
    }

    async findResult(windowId: string): Promise<EventResult | null> {
        const [row] = await this.db
            .select()
            .from(schema.eventResults)
            .where(eq(schema.eventResults.windowId, windowId));

        return row ?? null;
    }

    async results(windowIds: Array<string>): Promise<Array<EventResult>> {
        if (windowIds.length === 0) {
            return [];
        }

        return this.db
            .select()
            .from(schema.eventResults)
            .where(inArray(schema.eventResults.windowId, windowIds));
    }

    async insertResult(result: EventResult): Promise<boolean> {
        const inserted = await this.db
            .insert(schema.eventResults)
            .values(result)
            .onConflictDoNothing()
            .returning({ windowId: schema.eventResults.windowId });

        return inserted.length > 0;
    }

    async finalizedWindowIds(windowIds: Array<string>): Promise<Array<string>> {
        if (windowIds.length === 0) {
            return [];
        }

        const rows = await this.db
            .select({ windowId: schema.eventResults.windowId })
            .from(schema.eventResults)
            .where(inArray(schema.eventResults.windowId, windowIds));

        return rows.map((row) => row.windowId);
    }
}
