import type {
    AllianceInvite,
    AllianceInviteQuery,
    AllianceInviteRepository,
} from "@4x-engine/core";
import { and, asc, count, desc, eq, gt, inArray, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { Executor } from "../config/database.js";
import { allianceInvites } from "../schema.js";

export class PgAllianceInviteRepository implements AllianceInviteRepository {
    constructor(private readonly db: Executor) {}

    listOfAlliance(allianceId: string, query: AllianceInviteQuery): Promise<Array<AllianceInvite>> {
        return this.page(eq(allianceInvites.allianceId, allianceId), allianceInvites.baseId, query);
    }

    listOfBase(baseId: string, query: AllianceInviteQuery): Promise<Array<AllianceInvite>> {
        return this.page(eq(allianceInvites.baseId, baseId), allianceInvites.allianceId, query);
    }

    async find(allianceId: string, baseId: string): Promise<AllianceInvite | null> {
        const [row] = await this.db
            .select()
            .from(allianceInvites)
            .where(sameInvite(allianceId, baseId));

        return row ?? null;
    }

    async countOthers(allianceId: string, exceptBaseId: string, now: Date): Promise<number> {
        const [row] = await this.db
            .select({ count: count() })
            .from(allianceInvites)
            .where(
                and(
                    eq(allianceInvites.allianceId, allianceId),
                    ne(allianceInvites.baseId, exceptBaseId),
                    gt(allianceInvites.expiresAt, now)
                )
            );

        return row.count;
    }

    async invitedBaseIds(allianceId: string): Promise<Array<string>> {
        const rows = await this.db
            .select({ baseId: allianceInvites.baseId })
            .from(allianceInvites)
            .where(eq(allianceInvites.allianceId, allianceId));

        return rows.map(({ baseId }) => baseId);
    }

    async save(invite: AllianceInvite): Promise<void> {
        const { byBaseId, rankId, invitedAt, expiresAt } = invite;

        await this.db
            .insert(allianceInvites)
            .values(invite)
            .onConflictDoUpdate({
                target: [allianceInvites.allianceId, allianceInvites.baseId],
                set: { byBaseId, rankId, invitedAt, expiresAt },
            });
    }

    async delete(allianceId: string, baseId: string): Promise<void> {
        await this.db.delete(allianceInvites).where(sameInvite(allianceId, baseId));
    }

    async deleteOfBases(baseIds: ReadonlyArray<string>): Promise<void> {
        await this.db.delete(allianceInvites).where(inArray(allianceInvites.baseId, [...baseIds]));
    }

    async prune(before: Date, limit: number): Promise<number> {
        const expired = this.db
            .select({ ctid: sql`ctid` })
            .from(allianceInvites)
            .where(lt(allianceInvites.expiresAt, before))
            .orderBy(asc(allianceInvites.expiresAt))
            .limit(limit)
            .for("update", { skipLocked: true });

        // As an array the query runs once. After `in` it could run again, and pass the limit.
        const { rowCount } = await this.db
            .delete(allianceInvites)
            .where(sql`ctid = any(array(${expired}))`);
        return rowCount ?? 0;
    }

    /** One owner's pending invites, newest first; `other` tells those of one moment apart. */
    private page(
        owner: SQL,
        other: PgColumn,
        { now, limit, after }: AllianceInviteQuery
    ): Promise<Array<AllianceInvite>> {
        const { invitedAt, expiresAt } = allianceInvites;

        return this.db
            .select()
            .from(allianceInvites)
            .where(
                and(
                    owner,
                    gt(expiresAt, now),
                    after &&
                        or(
                            lt(invitedAt, after.invitedAt),
                            and(eq(invitedAt, after.invitedAt), lt(other, after.id))
                        )
                )
            )
            .orderBy(desc(invitedAt), desc(other))
            .limit(limit);
    }
}

function sameInvite(allianceId: string, baseId: string) {
    return and(eq(allianceInvites.allianceId, allianceId), eq(allianceInvites.baseId, baseId));
}
