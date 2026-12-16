import type { Prize, PrizeCursor, PrizeRepository } from "@4x-engine/core";
import { and, count, desc, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { prizes } from "../schema.js";

/** Prizes that can be claimed at `now`: not claimed, and not expired. */
const claimable = (now: Date): SQL =>
    and(isNull(prizes.claimedAt), or(isNull(prizes.expiresAt), gt(prizes.expiresAt, now)))!;

/** Prizes that a base collects; see PrizeRepository. */
export class PgPrizeRepository implements PrizeRepository {
    constructor(private readonly db: Executor) {}

    async insert(won: Array<Prize>): Promise<void> {
        if (won.length > 0) {
            await this.db.insert(prizes).values(won).onConflictDoNothing();
        }
    }

    async find(baseId: string, prizeId: string, lock = false): Promise<Prize | null> {
        const query = this.db
            .select()
            .from(prizes)
            .where(and(eq(prizes.id, prizeId), eq(prizes.baseId, baseId)));
        const [row] = await (lock ? query.for("update") : query);

        return row ?? null;
    }

    listClaimable(
        baseId: string,
        now: Date,
        { limit, after, lock = false }: { limit: number; after?: PrizeCursor; lock?: boolean }
    ): Promise<Array<Prize>> {
        const older = after
            ? sql`(${prizes.createdAt}, ${prizes.id}) < (${after.createdAt.toISOString()}::timestamptz, ${after.id}::uuid)`
            : sql`true`;

        const query = this.db
            .select()
            .from(prizes)
            .where(and(eq(prizes.baseId, baseId), claimable(now), older))
            .orderBy(desc(prizes.createdAt), desc(prizes.id))
            .limit(limit);

        return lock ? query.for("update") : query;
    }

    async countClaimable(baseId: string, now: Date): Promise<number> {
        const [{ claimableCount }] = await this.db
            .select({ claimableCount: count() })
            .from(prizes)
            .where(and(eq(prizes.baseId, baseId), claimable(now)));

        return claimableCount;
    }

    async markClaimed(prizeIds: Array<string>, at: Date): Promise<number> {
        if (prizeIds.length === 0) {
            return 0;
        }

        const claimed = await this.db
            .update(prizes)
            .set({ claimedAt: at })
            .where(and(inArray(prizes.id, prizeIds), isNull(prizes.claimedAt)))
            .returning({ id: prizes.id });

        return claimed.length;
    }

    async prune(before: Date, limit: number): Promise<number> {
        // Skips the prizes a claim holds: a claim locks them in an order of its own, so waiting
        // for one could deadlock. The claim pays them, and a later pass deletes them.
        const { rowCount } = await this.db.execute(sql`
            delete from ${prizes} where ${prizes.id} = any(array(
                select ${prizes.id} from ${prizes}
                where ${prizes.claimedAt} < ${before.toISOString()}
                    or ${prizes.expiresAt} < ${before.toISOString()}
                limit ${limit} for update skip locked
            ))
        `);

        return rowCount ?? 0;
    }
}
