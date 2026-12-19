import {
    RetryWork,
    type ActionKeyRepository,
    type PlayerAction,
    type SavedAction,
} from "@4x-engine/core";
import { and, asc, eq, lt, sql } from "drizzle-orm";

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

    /** Passes over keys that another server is deleting instead of waiting for them. */
    async deleteByAccount(accountId: string): Promise<number> {
        // An action in progress holds its key, and may wait for a base that the deletion holds.
        const kept = this.db
            .select({ ctid: sql`ctid` })
            .from(actionKeys)
            .where(eq(actionKeys.accountId, accountId))
            .for("update", { skipLocked: true });

        const { rowCount } = await this.db
            .delete(actionKeys)
            .where(sql`ctid = any(array(${kept}))`);
        return rowCount ?? 0;
    }

    async prune(before: Date, limit: number): Promise<number> {
        const old = this.db
            .select({ ctid: sql`ctid` })
            .from(actionKeys)
            .where(lt(actionKeys.createdAt, before))
            .orderBy(asc(actionKeys.createdAt))
            .limit(limit)
            .for("update", { skipLocked: true });

        // As an array the query runs once. After `in` it could run again, and pass the limit.
        const { rowCount } = await this.db.delete(actionKeys).where(sql`ctid = any(array(${old}))`);
        return rowCount ?? 0;
    }
}

function sameKey({ accountId, key }: PlayerAction) {
    return and(eq(actionKeys.accountId, accountId), eq(actionKeys.key, key));
}
