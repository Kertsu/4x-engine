import { randomUUID } from "node:crypto";

import {
    addSeconds,
    type Clock,
    type Repositories,
    type SessionRevocation,
    type UnitOfWork,
    type VerifiedAccess,
} from "@4x-engine/core";

import type { AccessTokens } from "./access-token.js";
import { DEFAULT_ACCESS_TOKEN_TTL_SECONDS, type AuthSettings } from "./auth-settings.js";
import { newRefreshToken } from "./refresh-token.js";

/** What a client signs in with: a short-lived access token, and the token that renews it. */
export type SessionTokens = { accessToken: string; refreshToken: string };

/** How a session starts. */
export type SessionStart = {
    /** What the client calls the device, already checked by the caller. */
    deviceLabel?: string;
};

/** Responsible for sessions and their tokens: starting and ending them. */
export class SessionService {
    private readonly accessTokenTtlSeconds: number;

    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly tokens: AccessTokens,
        settings: AuthSettings
    ) {
        this.accessTokenTtlSeconds =
            settings.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
    }

    /** Starts a session of the account in a unit of work of its own. */
    start(accountId: string, options: SessionStart = {}): Promise<SessionTokens> {
        return this.unitOfWork.run((repositories) =>
            this.startIn(repositories, accountId, options)
        );
    }

    /**
     * Starts a session of the account in the caller's unit of work, which saves it, and returns
     * its first tokens.
     */
    async startIn(
        repositories: Repositories,
        accountId: string,
        { deviceLabel }: SessionStart = {}
    ): Promise<SessionTokens> {
        const now = this.clock.now();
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

    private accessToken(accountId: string, sessionId: string): string {
        const expiresAt = addSeconds(this.clock.now(), this.accessTokenTtlSeconds);

        return this.tokens.issue({ accountId, sessionId, expiresAt });
    }
}
