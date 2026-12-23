import {
    RetryWork,
    type ActionKeyRepository,
    type PlayerAction,
    type SavedAction,
} from "@4x-engine/core";
import { and, asc, eq, lt, sql, type SQL } from "drizzle-orm";

import { ACTION_KEY_LOCK_CLASS } from "../config/advisory-locks.js";
import type { Executor } from "../config/database.js";
import { actionKeys } from "../schema.js";
import { waitBriefly } from "./brief-wait.js";

export class PgActionKeyRepository implements ActionKeyRepository {
    constructor(private readonly db: Executor) {}

    /**
     * Whoever saves a key holds its lock too, and only tries it at first: so a key that nobody else
     * uses costs one query, and only a copy of an action in progress sets the limits of a wait.
     */
    async claim<Result>(action: PlayerAction, at: Date): Promise<SavedAction<Result> | null> {
        const key = keyLock(action);
        if (await this.insert(action, at, sql`where pg_try_advisory_xact_lock(${key})`)) {
            return null;
        }
        const saved = await this.find<Result>(action);
        if (saved) {
            return saved;
        }

        // Another unit of work is carrying it out: waits for its end, then has the key or finds it.
        // Shared, so that the copies get the answer together and don't wait for each other.
        const claimed = await waitBriefly(this.db, () =>
            this.insert(action, at, sql`from pg_advisory_xact_lock_shared(${key})`)
        );
        if (claimed) {
            return null;
        }
        const finished = await this.find<Result>(action);
        // Maintenance deleted it between the two queries, so the key is free again.
        if (!finished) {
            throw new RetryWork();
        }

        return finished;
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

    /** Saves the key if `lock`, the end of the query, takes its lock and nobody saved it before. */
    private async insert(action: PlayerAction, at: Date, lock: SQL): Promise<boolean> {
        const { accountId, key, requestHash } = action;
        const { rowCount } = await this.db.execute(sql`insert into ${actionKeys}
                (account_id, key, request_hash, created_at)
            select ${accountId}::uuid, ${key}::uuid, ${requestHash}, ${at.toISOString()}::timestamptz
            ${lock}
            on conflict do nothing`);
        return rowCount === 1;
    }

    private async find<Result>(action: PlayerAction): Promise<SavedAction<Result> | undefined> {
        const [saved] = await this.db
            .select({
                requestHash: actionKeys.requestHash,
                result: sql<Result>`${actionKeys.result}`,
            })
            .from(actionKeys)
            .where(sameKey(action));
        return saved;
    }
}

function sameKey({ accountId, key }: PlayerAction) {
    return and(eq(actionKeys.accountId, accountId), eq(actionKeys.key, key));
}

/** The arguments of the key's lock: the same for a key in capitals, as in the table. */
function keyLock({ accountId, key }: PlayerAction): SQL {
    return sql`${sql.raw(String(ACTION_KEY_LOCK_CLASS))}, hashtext(${`${accountId} ${key.toLowerCase()}`}::text)`;
}
