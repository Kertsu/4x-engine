import { RetryWork, type World, type WorldRepository } from "@4x-engine/core";
import { desc, eq } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { uniqueViolation } from "../error/postgres-errors.js";
import * as schema from "../schema.js";

/** Worlds, numbered in the order they opened. */
export class PgWorldRepository implements WorldRepository {
    constructor(private readonly db: Executor) {}

    async findById(id: string): Promise<World | null> {
        const [world] = await this.db.select().from(schema.worlds).where(eq(schema.worlds.id, id));

        return world ?? null;
    }

    async getNewest(): Promise<World> {
        const [world] = await this.db
            .select()
            .from(schema.worlds)
            .orderBy(desc(schema.worlds.number))
            .limit(1);
        if (!world) {
            throw new Error("the database has no world: boot opens the first one");
        }

        return world;
    }

    async insert(world: World): Promise<void> {
        // Two operators opening a world at once both read the same newest one. The second insert
        // waits for the first at the number's index and fails once it commits: it starts again.
        await this.db
            .insert(schema.worlds)
            .values(world)
            .catch((error: unknown) => {
                if (uniqueViolation(error) === schema.WORLD_NUMBER_KEY) {
                    throw new RetryWork();
                }
                throw error;
            });
    }
}
