import { AccountErrors, CommonErrors, type Clock, type UnitOfWork } from "@4x-engine/core";

import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import { toIdentityViews } from "../identity/identity-view.js";
import type { SessionService, SessionStart, SessionTokens } from "../session/session-service.js";
import type { AccountView } from "./account-view.js";
import { withNewAccountPlace, type NewAccountLimit } from "./new-account-limit.js";
import { createAccountIn } from "./new-account.js";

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
     * Creates an account and its first session together: neither is saved without the other. It
     * takes a place of `newAccounts`, and gives it back when it fails.
     *
     * Throws `DEV_AUTH_OFF`, and changes nothing, unless the server runs with DEV_AUTH, and
     * `RATE_LIMITED` before any work on the database when `newAccounts` has no place left.
     */
    async createAccount(
        session: SessionStart = {},
        newAccounts?: NewAccountLimit
    ): Promise<CreatedAccount> {
        this.requireDevAuth();

        return withNewAccountPlace(newAccounts, () =>
            this.domainEvents.run(this.unitOfWork, async (repositories, domainEvents) => {
                const account = await createAccountIn(repositories, this.clock.now());
                const { accessToken, refreshToken } = await this.sessions.startIn(
                    { ...repositories, domainEvents },
                    account.id,
                    session
                );

                return { accountId: account.id, accessToken, refreshToken };
            })
        );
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
        const found = await this.unitOfWork.run(async ({ accounts, identities }) => ({
            account: await accounts.findById(accountId),
            identities: await identities.listByAccount(accountId),
        }));
        if (!found.account) {
            throw CommonErrors.NOT_FOUND("no such account");
        }

        return {
            id: found.account.id,
            createdAt: found.account.createdAt.toISOString(),
            identities: toIdentityViews(found.identities),
            deletesAt: found.account.deletion?.deletesAt.toISOString() ?? null,
        };
    }
}
