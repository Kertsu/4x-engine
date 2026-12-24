import type {
    RefreshableSession,
    RefreshTokenRotation,
    Session,
    SessionRepository,
    SessionRevocation,
} from "@4x-engine/core";
import { and, asc, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { notificationDevices, sessions, spentRefreshTokens } from "../schema.js";

/** What a session row holds besides the hash of its refresh token. */
const SESSION_COLUMNS = {
    id: sessions.id,
    accountId: sessions.accountId,
    createdAt: sessions.createdAt,
    lastRefreshedAt: sessions.lastRefreshedAt,
    revokedAt: sessions.revokedAt,
    revokeReason: sessions.revokeReason,
    deviceLabel: sessions.deviceLabel,
};

export class PgSessionRepository implements SessionRepository {
    constructor(private readonly db: Executor) {}

    async create(session: Session, refreshTokenHash: string): Promise<void> {
        await this.db.insert(sessions).values({ ...session, refreshTokenHash });
    }

    async findById(id: string): Promise<Session | null> {
        const [row] = await this.db
            .select(SESSION_COLUMNS)
            .from(sessions)
            .where(eq(sessions.id, id));

        return row ?? null;
    }

    async listByIds(ids: ReadonlyArray<string>): Promise<ReadonlyArray<Session>> {
        if (ids.length === 0) {
            return [];
        }

        // One parameter however many: a list of them has a limit.
        return this.db
            .select(SESSION_COLUMNS)
            .from(sessions)
            .where(sql`${sessions.id} = any(${sql.param([...ids])}::uuid[])`);
    }

    async listByAccount(accountId: string, limit: number): Promise<ReadonlyArray<Session>> {
        return this.db
            .select(SESSION_COLUMNS)
            .from(sessions)
            .where(eq(sessions.accountId, accountId))
            .orderBy(desc(sessions.createdAt), desc(sessions.id))
            .limit(limit);
    }

    async listUnrevoked(accountId: string): Promise<ReadonlyArray<Session>> {
        return this.db
            .select(SESSION_COLUMNS)
            .from(sessions)
            .where(and(eq(sessions.accountId, accountId), isNull(sessions.revokedAt)))
            .orderBy(desc(sessions.createdAt), desc(sessions.id));
    }

    async lockForRefresh(id: string): Promise<RefreshableSession | null> {
        const [row] = await this.db
            .select({
                ...SESSION_COLUMNS,
                refreshTokenHash: sessions.refreshTokenHash,
                retryTokenHash: sessions.retryTokenHash,
                retryTokenUsedAt: sessions.retryTokenUsedAt,
            })
            .from(sessions)
            .where(eq(sessions.id, id))
            .for("update");
        if (!row) {
            return null;
        }

        const { refreshTokenHash, retryTokenHash, retryTokenUsedAt, ...session } = row;
        const retryToken =
            retryTokenHash !== null && retryTokenUsedAt !== null
                ? { hash: retryTokenHash, usedAt: retryTokenUsedAt }
                : null;
        return { session, refreshTokenHash, retryToken };
    }

    async hasSpent(sessionId: string, hash: string, issuedAfter: Date): Promise<boolean> {
        const rows = await this.db
            .select({ sessionId: spentRefreshTokens.sessionId })
            .from(spentRefreshTokens)
            .where(
                and(
                    eq(spentRefreshTokens.sessionId, sessionId),
                    eq(spentRefreshTokens.tokenHash, hash),
                    gt(spentRefreshTokens.issuedAt, issuedAfter)
                )
            );

        return rows.length > 0;
    }

    async rotate({
        sessionId,
        refreshTokenHash,
        refreshedAt,
        spent,
        retryToken,
    }: RefreshTokenRotation): Promise<void> {
        await this.db
            .update(sessions)
            .set({
                refreshTokenHash,
                lastRefreshedAt: refreshedAt,
                retryTokenHash: retryToken.hash,
                retryTokenUsedAt: retryToken.usedAt,
            })
            .where(eq(sessions.id, sessionId));
        await this.db
            .insert(spentRefreshTokens)
            .values({ sessionId, tokenHash: spent.hash, issuedAt: spent.issuedAt });
    }

    async revoke(
        { accountId, sessionIds, reason }: SessionRevocation,
        at: Date
    ): Promise<ReadonlyArray<string>> {
        if (sessionIds !== "all" && sessionIds.length === 0) {
            return [];
        }

        const revoked = await this.db
            .update(sessions)
            .set({ revokedAt: at, revokeReason: reason })
            .where(
                and(
                    eq(sessions.accountId, accountId),
                    isNull(sessions.revokedAt),
                    sessionIds === "all" ? undefined : inArray(sessions.id, [...sessionIds])
                )
            )
            .returning({ id: sessions.id });

        return revoked.map(({ id }) => id);
    }

    async pruneExpired(refreshedBefore: Date, limit: number): Promise<number> {
        const old = await this.db
            .select({ id: sessions.id })
            .from(sessions)
            .where(lt(sessions.lastRefreshedAt, refreshedBefore))
            .orderBy(asc(sessions.lastRefreshedAt))
            .limit(limit)
            .for("update", { skipLocked: true });
        if (old.length === 0) {
            return 0;
        }

        // One parameter however many: a list of them has a limit.
        const ids = sql`any(${sql.param(old.map(({ id }) => id))}::uuid[])`;
        // The devices go with their sessions (on delete cascade), in no order of their own: locked
        // first in the order that registrations take them in, so this never deadlocks with one.
        await this.db
            .select({ tokenHash: notificationDevices.tokenHash })
            .from(notificationDevices)
            .where(sql`${notificationDevices.sessionId} = ${ids}`)
            .orderBy(notificationDevices.tokenHash)
            .for("update");
        const { rowCount } = await this.db.delete(sessions).where(sql`${sessions.id} = ${ids}`);
        return rowCount ?? 0;
    }

    async deleteAll(accountId: string): Promise<number> {
        // The spent tokens go with them (on delete cascade).
        const { rowCount } = await this.db
            .delete(sessions)
            .where(eq(sessions.accountId, accountId));
        return rowCount ?? 0;
    }

    async pruneSpent(issuedBefore: Date, limit: number): Promise<number> {
        const old = this.db
            .select({ ctid: sql`ctid` })
            .from(spentRefreshTokens)
            .where(lt(spentRefreshTokens.issuedAt, issuedBefore))
            .orderBy(asc(spentRefreshTokens.issuedAt))
            .limit(limit)
            .for("update", { skipLocked: true });

        const { rowCount } = await this.db
            .delete(spentRefreshTokens)
            .where(sql`ctid = any(array(${old}))`);
        return rowCount ?? 0;
    }
}
