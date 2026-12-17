import { randomUUID } from "node:crypto";

import {
    addMilliseconds,
    addSeconds,
    capReason,
    CommonErrors,
    isSessionLive,
    SessionErrors,
    SessionRevoked,
    sessionsPastCap,
    MS_PER_DAY,
    REFRESH_RETRY_SECONDS,
    type Clock,
    type RefreshableSession,
    type Repositories,
    type Session,
    type SessionRevocation,
    type SessionRevokeReason,
    type UnitOfWork,
    type VerifiedAccess,
} from "@4x-engine/core";

import { safeEquals } from "../shared/safe-equals.js";
import type { AccessTokens } from "./access-token.js";
import {
    DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
    DEFAULT_MAX_SESSIONS_PER_ACCOUNT,
    DEFAULT_REFRESH_TOKEN_TTL_DAYS,
    type AuthSettings,
} from "./auth-settings.js";
import { newRefreshToken, readRefreshToken } from "./refresh-token.js";

/** What a client signs in with: a short-lived access token, and the token that renews it. */
export type SessionTokens = { accessToken: string; refreshToken: string };

/** What a refresh comes to: new tokens, or why there are none. Revoking needs a commit first. */
type RefreshOutcome =
    | { tokens: SessionTokens }
    | { revoked: SessionRevokeReason }
    | { refused: "INVALID_REFRESH_TOKEN" | "SESSION_EXPIRED" };

/** How a session starts. */
export type SessionStart = {
    /** What the client calls the device, already checked by the caller. */
    deviceLabel?: string;
};

/** Responsible for sessions and their tokens: starting, refreshing and ending them. */
export class SessionService {
    private readonly accessTokenTtlSeconds: number;
    private readonly refreshTokenTtlDays: number;
    private readonly maxSessions: number;

    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly tokens: AccessTokens,
        settings: AuthSettings
    ) {
        this.accessTokenTtlSeconds =
            settings.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
        this.refreshTokenTtlDays = settings.refreshTokenTtlDays ?? DEFAULT_REFRESH_TOKEN_TTL_DAYS;
        this.maxSessions = settings.maxSessionsPerAccount ?? DEFAULT_MAX_SESSIONS_PER_ACCOUNT;
    }

    /** Starts a session of the account in a unit of work of its own. */
    start(accountId: string, options: SessionStart = {}): Promise<SessionTokens> {
        return this.unitOfWork.run((repositories) =>
            this.startIn(repositories, accountId, options)
        );
    }

    /**
     * Starts a session of the account in the caller's unit of work, which saves it, and returns
     * its first tokens. Under the limit of sessions per account, it revokes the oldest of the
     * account's other sessions past it (`session-cap`), or with a limit of 1 all of them
     * (`signed-in-elsewhere`), and every expired one with them. It locks the account first, so
     * sessions that start at once take turns and never leave more than the limit.
     *
     * Throws `NOT_FOUND` for an account that doesn't exist.
     */
    async startIn(
        repositories: Repositories,
        accountId: string,
        { deviceLabel }: SessionStart = {}
    ): Promise<SessionTokens> {
        if (!(await repositories.accounts.lockForSessions(accountId))) {
            throw CommonErrors.NOT_FOUND("no such account");
        }
        const now = this.clock.now();
        const pastCap = sessionsPastCap(await repositories.sessions.listUnrevoked(accountId), {
            now,
            maxSessions: this.maxSessions,
            refreshTokenTtlDays: this.refreshTokenTtlDays,
        });
        await this.revokeSessions(repositories, {
            accountId,
            sessionIds: pastCap.map(({ id }) => id),
            reason: capReason(this.maxSessions),
        });

        const session = {
            id: randomUUID(),
            accountId,
            createdAt: now,
            lastRefreshedAt: now,
            revokedAt: null,
            revokeReason: null,
            deviceLabel: deviceLabel ?? null,
        };
        const refreshToken = newRefreshToken(session.id);

        await repositories.sessions.create(session, refreshToken.hash);

        return {
            accessToken: this.accessToken(accountId, session.id),
            refreshToken: refreshToken.token,
        };
    }

    /**
     * Replaces a session's refresh token with a new one, and gives a new access token with it.
     * The session then lasts a refresh token lifetime from now.
     *
     * The token whose use issued the current one may be sent again for REFRESH_RETRY_SECONDS
     * after that first use, as when its answer was lost: it gets a new pair in place of the
     * current one, which then counts as spent. Sending any other refresh token that was replaced
     * before revokes its session (`refresh-reuse`): either it was stolen, or the answer to its
     * refresh was lost, and nobody can tell which. A token that was never issued changes nothing,
     * nor does one that would have expired by now.
     *
     * Throws `INVALID_REFRESH_TOKEN` for those, `SESSION_EXPIRED` for a current token of a session
     * that wasn't refreshed for a refresh token lifetime, and `SESSION_REVOKED` for one of a
     * revoked session, or one this refresh revoked.
     */
    async refresh(refreshToken: string): Promise<SessionTokens> {
        const presented = readRefreshToken(refreshToken);
        if (!presented) {
            throw SessionErrors.INVALID_REFRESH_TOKEN();
        }

        const outcome = await this.unitOfWork.run(async (repositories): Promise<RefreshOutcome> => {
            const refreshable = await repositories.sessions.lockForRefresh(presented.sessionId);
            if (!refreshable) {
                return { refused: "INVALID_REFRESH_TOKEN" };
            }
            if (safeEquals(refreshable.refreshTokenHash, presented.hash)) {
                return this.rotate(repositories, refreshable, "current");
            }
            if (this.isRetry(refreshable, presented.hash)) {
                return this.rotate(repositories, refreshable, "retry");
            }

            return this.answerSpent(repositories, refreshable.session, presented.hash);
        });

        if ("tokens" in outcome) {
            return outcome.tokens;
        }
        if ("revoked" in outcome) {
            throw new SessionRevoked(outcome.revoked);
        }
        throw SessionErrors[outcome.refused]();
    }

    /** Ends the caller's session. Its tokens stop working at once. */
    async logout({ accountId, sessionId }: VerifiedAccess): Promise<void> {
        await this.unitOfWork.run((repositories) =>
            this.revokeSessions(repositories, {
                accountId,
                sessionIds: [sessionId],
                reason: "logout",
            })
        );
    }

    /** Ends every session of the caller's account, the caller's own too. */
    async signOutEverywhere({ accountId }: VerifiedAccess): Promise<void> {
        await this.unitOfWork.run((repositories) =>
            this.revokeSessions(repositories, {
                accountId,
                sessionIds: "all",
                reason: "sign-out-everywhere",
            })
        );
    }

    /**
     * The one way a session is revoked, in the unit of work that has the reason to, and with it:
     * whatever else that work changes commits or rolls back together with the revocation. Returns
     * the ids it revoked; those revoked before keep their first reason.
     *
     * For "all" it locks the account first, so a session that starts meanwhile is either revoked
     * too or starts after. A caller that holds the lock of one of the account's sessions must
     * name its sessions instead, or it takes the two locks in the wrong order.
     */
    async revokeSessions(
        repositories: Repositories,
        revocation: SessionRevocation
    ): Promise<ReadonlyArray<string>> {
        if (revocation.sessionIds === "all") {
            await repositories.accounts.lockForSessions(revocation.accountId);
        }

        return repositories.sessions.revoke(revocation, this.clock.now());
    }

    /**
     * Whether the token is the one whose use issued the current token, sent again within
     * REFRESH_RETRY_SECONDS of that first use. Once the current token is used, it is the one a
     * retry may send, so a token whose successor was used never is.
     */
    private isRetry({ retryToken }: RefreshableSession, hash: string): boolean {
        if (!retryToken || !safeEquals(retryToken.hash, hash)) {
            return false;
        }

        // By this server's clock: one that is behind lengthens the window by as much.
        const until = addSeconds(retryToken.usedAt, REFRESH_RETRY_SECONDS);
        return this.clock.now() < until;
    }

    /**
     * Replaces the current refresh token of a session that `lockForRefresh` locked: when it is
     * sent (`current`), or when the token it was issued for is sent again in time (`retry`). The
     * replaced token counts as spent either way, with its own time of issue.
     */
    private async rotate(
        repositories: Repositories,
        { session, refreshTokenHash, retryToken }: RefreshableSession,
        sent: "current" | "retry"
    ): Promise<RefreshOutcome> {
        const now = this.clock.now();
        if (session.revokeReason) {
            return { revoked: session.revokeReason };
        }
        if (!isSessionLive(session, now, this.refreshTokenTtlDays)) {
            return { refused: "SESSION_EXPIRED" };
        }

        const next = newRefreshToken(session.id);
        // A server whose clock is behind the last one's doesn't move the session's time back.
        const refreshedAt = now > session.lastRefreshedAt ? now : session.lastRefreshedAt;
        await repositories.sessions.rotate({
            sessionId: session.id,
            refreshTokenHash: next.hash,
            refreshedAt,
            spent: { hash: refreshTokenHash, issuedAt: session.lastRefreshedAt },
            // A retry keeps the first use's time, so it never extends the window.
            retryToken:
                sent === "retry" && retryToken
                    ? retryToken
                    : { hash: refreshTokenHash, usedAt: refreshedAt },
        });

        return {
            tokens: {
                accessToken: this.accessToken(session.accountId, session.id),
                refreshToken: next.token,
            },
        };
    }

    /**
     * For a token of a session that `lockForRefresh` locked that isn't its current one. Only a
     * token the session really had ends it, and only while it would still work had it not been
     * replaced: by then its holder could have refreshed with it.
     */
    private async answerSpent(
        repositories: Repositories,
        session: Session,
        hash: string
    ): Promise<RefreshOutcome> {
        const lifetimeMs = this.refreshTokenTtlDays * MS_PER_DAY;
        const issuedAfter = addMilliseconds(this.clock.now(), -lifetimeMs);
        if (!(await repositories.sessions.hasSpent(session.id, hash, issuedAfter))) {
            return { refused: "INVALID_REFRESH_TOKEN" };
        }

        if (session.revokeReason) {
            return { revoked: session.revokeReason };
        }
        await this.revokeSessions(repositories, {
            accountId: session.accountId,
            sessionIds: [session.id],
            reason: "refresh-reuse",
        });

        return { revoked: "refresh-reuse" };
    }

    private accessToken(accountId: string, sessionId: string): string {
        const expiresAt = addSeconds(this.clock.now(), this.accessTokenTtlSeconds);

        return this.tokens.issue({ accountId, sessionId, expiresAt });
    }
}
