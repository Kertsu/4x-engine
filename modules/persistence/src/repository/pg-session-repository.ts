import type {
    RefreshableSession,
    RefreshTokenRotation,
    Session,
    SessionRepository,
    SessionRevocation,
} from "@4x-engine/core";
import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { sessions, spentRefreshTokens } from "../schema.js";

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

    async listUnrevoked(accountId: string): Promise<ReadonlyArray<Session>> {
        return this.db
            .select(SESSION_COLUMNS)
            .from(sessions)
            .where(and(eq(sessions.accountId, accountId), isNull(sessions.revokedAt)))
            .orderBy(desc(sessions.createdAt), desc(sessions.id));
    }

    async lockForRefresh(id: string): Promise<RefreshableSession | null> {
        const [row] = await this.db
            .select({ ...SESSION_COLUMNS, refreshTokenHash: sessions.refreshTokenHash })
            .from(sessions)
            .where(eq(sessions.id, id))
            .for("update");
        if (!row) {
            return null;
        }

        const { refreshTokenHash, ...session } = row;
        return { session, refreshTokenHash };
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
    }: RefreshTokenRotation): Promise<void> {
        await this.db
            .update(sessions)
            .set({ refreshTokenHash, lastRefreshedAt: refreshedAt })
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
}
