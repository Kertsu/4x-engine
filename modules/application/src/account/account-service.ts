import { randomUUID } from "node:crypto";

import { CommonErrors, type Clock, type UnitOfWork } from "@4x-engine/core";

import type { SessionService, SessionStart, SessionTokens } from "../session/session-service.js";
import type { AccountView } from "./account-view.js";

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
            await repositories.analytics.append([
                {
                    kind: "account.created",
                    occurredAt: account.createdAt,
                    accountId: account.id,
                    baseId: null,
                    worldId: null,
                    allianceId: null,
                    attributes: {},
                },
            ]);
            const tokens = await this.sessions.startIn(repositories, account.id, session);

            return { accountId: account.id, ...tokens };
        });
    }

    /** The caller's own account. Throws `NOT_FOUND` when it doesn't exist. */
    async getAccount(accountId: string): Promise<AccountView> {
        const account = await this.unitOfWork.run(({ accounts }) => accounts.findById(accountId));
        if (!account) {
            throw CommonErrors.NOT_FOUND("no such account");
        }

        return { id: account.id, createdAt: account.createdAt.toISOString() };
    }
}
