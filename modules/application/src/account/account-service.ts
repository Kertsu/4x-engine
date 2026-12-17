import { randomUUID } from "node:crypto";

import type { Clock, UnitOfWork } from "@4x-engine/core";

import type { SessionService, SessionStart, SessionTokens } from "../session/session-service.js";

/** A new account, signed in with a session of its own. */
export type CreatedAccount = SessionTokens & { accountId: string };

/** Responsible for player accounts. */
export class AccountService {
    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly sessions: SessionService
    ) {}

    /** Creates an account and its first session together: neither is saved without the other. */
    async createAccount(name: string, session: SessionStart = {}): Promise<CreatedAccount> {
        const account = { id: randomUUID(), name, createdAt: this.clock.now() };

        return this.unitOfWork.run(async (repositories) => {
            await repositories.accounts.create(account);
            const tokens = await this.sessions.startIn(repositories, account.id, session);

            return { accountId: account.id, ...tokens };
        });
    }
}
