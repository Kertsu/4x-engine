import type { Season, SeasonRepository } from "@4x-engine/core";
import { desc, eq } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

type SeasonRow = typeof schema.seasons.$inferSelect;

/** Phase times are stored as ISO strings inside jsonb. */
function fromSeasonRow(row: SeasonRow): Season {
    return {
        ...row,
        phases: row.phases.map((phase) => ({
            ...phase,
            startsAt: new Date(phase.startsAt),
            endsAt: new Date(phase.endsAt),
        })),
    };
}

/** League seasons. */
export class PgSeasonRepository implements SeasonRepository {
    constructor(private readonly db: Executor) {}

    async insert(season: Season): Promise<void> {
        await this.db.insert(schema.seasons).values({
            ...season,
            phases: season.phases.map((phase) => ({
                ...phase,
                startsAt: phase.startsAt.toISOString(),
                endsAt: phase.endsAt.toISOString(),
            })),
        });
    }

    async find(id: string): Promise<Season | null> {
        const [row] = await this.db.select().from(schema.seasons).where(eq(schema.seasons.id, id));

        return row ? fromSeasonRow(row) : null;
    }

    async findForUpdate(id: string): Promise<Season | null> {
        const [row] = await this.db
            .select()
            .from(schema.seasons)
            .where(eq(schema.seasons.id, id))
            .for("update");

        return row ? fromSeasonRow(row) : null;
    }

    async list(): Promise<Array<Season>> {
        const rows = await this.db
            .select()
            .from(schema.seasons)
            .orderBy(desc(schema.seasons.createdAt), desc(schema.seasons.id));

        return rows.map(fromSeasonRow);
    }

    async close(season: Season): Promise<void> {
        await this.db
            .update(schema.seasons)
            .set({ closedAt: season.closedAt, nextTiers: season.nextTiers })
            .where(eq(schema.seasons.id, season.id));
    }
}
