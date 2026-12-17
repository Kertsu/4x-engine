import type { Session, SessionRepository, SessionRevocation } from "@4x-engine/core";
import { and, eq, inArray, isNull } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { sessions } from "../schema.js";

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
