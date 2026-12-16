import {
    RetryWork,
    type ActionKeyRepository,
    type PlayerAction,
    type SavedAction,
} from "@4x-engine/core";
import { and, eq, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { actionKeys } from "../schema.js";

export class PgActionKeyRepository implements ActionKeyRepository {
    constructor(private readonly db: Executor) {}

    async claim<Result>(action: PlayerAction, at: Date): Promise<SavedAction<Result> | null> {
        const { rowCount } = await this.db
            .insert(actionKeys)
            .values({ ...action, createdAt: at })
            .onConflictDoNothing();
        if (rowCount === 1) {
            return null;
        }

        const [saved] = await this.db
            .select({
                requestHash: actionKeys.requestHash,
                result: sql<Result>`${actionKeys.result}`,
            })
            .from(actionKeys)
            .where(sameKey(action));
        // Maintenance deleted it between the two queries, so the key is free again.
        if (!saved) {
            throw new RetryWork();
        }

        return saved;
    }

    async saveResult(action: PlayerAction, result: unknown): Promise<void> {
        await this.db.update(actionKeys).set({ result }).where(sameKey(action));
    }
}

function sameKey({ accountId, key }: PlayerAction) {
    return and(eq(actionKeys.accountId, accountId), eq(actionKeys.key, key));
}
