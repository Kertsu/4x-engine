import { randomUUID } from "node:crypto";

import { AccountErrors, CommonErrors, type Clock, type UnitOfWork } from "@4x-engine/core";

import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import type { SessionService, SessionStart, SessionTokens } from "../session/session-service.js";
import type { AccountView } from "./account-view.js";

/** A new account, signed in with a session of its own. */
export type CreatedAccount = SessionTokens & { accountId: string };

/** Responsible for player accounts. */
export class AccountService {
    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly domainEvents: DomainEventBus,
        private readonly sessions: SessionService,
        /** Whether `createAccount` works (DEV_AUTH). */
        private readonly devAuth: boolean
    ) {}

    /**
     * Creates an account and its first session together: neither is saved without the other.
     * Throws `DEV_AUTH_OFF`, and changes nothing, unless the server runs with DEV_AUTH.
     */
    async createAccount(session: SessionStart = {}): Promise<CreatedAccount> {
        this.requireDevAuth();
        const account = { id: randomUUID(), createdAt: this.clock.now() };

        return this.domainEvents.run(this.unitOfWork, async (repositories, domainEvents) => {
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
            const tokens = await this.sessions.startIn(
                { ...repositories, domainEvents },
                account.id,
                session
            );

            return { accountId: account.id, ...tokens };
        });
    }

    /** Throws `DEV_AUTH_OFF` unless the server runs with DEV_AUTH, so `createAccount` works. */
    requireDevAuth(): void {
        if (!this.devAuth) {
            throw AccountErrors.DEV_AUTH_OFF(
                "this server creates no accounts here: it runs without DEV_AUTH=true"
            );
        }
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
