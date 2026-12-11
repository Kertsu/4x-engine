import type { EventRepository, EventSchedule, EventWindow } from "@4x-engine/core";
import { asc, eq, gt } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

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

    windows(): Promise<EventWindow[]> {
        return this.db
            .select()
            .from(schema.eventWindows)
            .orderBy(asc(schema.eventWindows.startsAt), asc(schema.eventWindows.id));
    }

    windowsEndingAfter(after: Date): Promise<EventWindow[]> {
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
        await this.db.insert(schema.eventSchedules).values(schedule);
    }

    async findSchedule(id: string): Promise<EventSchedule | null> {
        const [row] = await this.db
            .select()
            .from(schema.eventSchedules)
            .where(eq(schema.eventSchedules.id, id));

        return row ?? null;
    }

    schedules(): Promise<EventSchedule[]> {
        return this.db
            .select()
            .from(schema.eventSchedules)
            .orderBy(asc(schema.eventSchedules.anchorAt), asc(schema.eventSchedules.id));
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
}
