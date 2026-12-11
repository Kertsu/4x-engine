import type { EventRepository, EventWindow } from "@4x-engine/core";
import { asc, eq, gt } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

/** The event schedule; colony progress is stored by PgColonyRepository. */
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
}
