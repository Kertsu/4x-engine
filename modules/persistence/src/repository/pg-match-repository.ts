import type { Match, MatchRepository } from "@4x-engine/core";
import { desc, eq } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

/** Matches between worlds. */
export class PgMatchRepository implements MatchRepository {
    constructor(private readonly db: Executor) {}

    async insert(match: Match): Promise<void> {
        await this.db.insert(schema.matches).values(match);
    }

    async find(id: string): Promise<Match | null> {
        const [row] = await this.db.select().from(schema.matches).where(eq(schema.matches.id, id));

        return row ?? null;
    }

    list(): Promise<Array<Match>> {
        return this.db
            .select()
            .from(schema.matches)
            .orderBy(desc(schema.matches.createdAt), desc(schema.matches.id));
    }
}
