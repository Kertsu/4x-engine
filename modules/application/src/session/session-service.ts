import { randomUUID } from "node:crypto";

import { addSeconds, type Clock, type Repositories, type UnitOfWork } from "@4x-engine/core";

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

/** Responsible for sessions and their tokens: starting them. */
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

    private accessToken(accountId: string, sessionId: string): string {
        const expiresAt = addSeconds(this.clock.now(), this.accessTokenTtlSeconds);

        return this.tokens.issue({ accountId, sessionId, expiresAt });
    }
}
