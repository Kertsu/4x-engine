import {
    IdentityErrors,
    RetryWork,
    type Clock,
    type IdentityProvider,
    type UnitOfWork,
    type VerifiedIdentity,
} from "@4x-engine/core";

import { createAccountIn } from "../account/new-account.js";
import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import type { SessionService, SessionStart, SessionTokens } from "../session/session-service.js";

/** A signed-in player: the account, a new session's tokens, and whether the account is new. */
export type SignedIn = SessionTokens & { accountId: string; created: boolean };

/** A provider's subject, without anything else a provider said, such as an email. */
type Subject = Pick<VerifiedIdentity, "provider" | "subject">;

/** Responsible for the ways players sign in. */
export class IdentityService {
    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly domainEvents: DomainEventBus,
        private readonly sessions: SessionService,
        private readonly providers: ReadonlyMap<string, IdentityProvider>
    ) {}

    /**
     * Starts a session of the account the credential's identity belongs to, or of a new account
     * with that identity, created with it: the account, its identity and its session are saved
     * together or not at all. The new session ends the account's others as any new session does.
     *
     * Sent again, as when its answer was lost, it signs in to the same account with a new
     * session. Two sign-ins at once with a new identity, also on two servers, create one account:
     * the second waits for the first's identity, and then signs in to that account.
     *
     * Throws `UNKNOWN_IDENTITY_PROVIDER` and `INVALID_CREDENTIAL` (see `verify`), and changes
     * nothing then.
     */
    async signIn(
        provider: string,
        credential: unknown,
        session: SessionStart = {}
    ): Promise<SignedIn> {
        const identity = await this.verify(provider, credential);

        return this.domainEvents.run(this.unitOfWork, async (plain, domainEvents) => {
            // With the publisher: a new session ends the account's others, with their event.
            const repositories = { ...plain, domainEvents };
            const now = this.clock.now();
            const accountId = await repositories.identities.findAccountId(
                identity.provider,
                identity.subject
            );
            if (accountId) {
                const tokens = await this.sessions.startIn(repositories, accountId, session);
                return { accountId, created: false, ...tokens };
            }

            const account = await createAccountIn(repositories, now);
            const added = await repositories.identities.add({
                ...identity,
                accountId: account.id,
                linkedAt: now,
            });
            if (!added) {
                // Another sign-in created an account with it first: this one signs in to that.
                throw new RetryWork();
            }
            const tokens = await this.sessions.startIn(repositories, account.id, session);

            return { accountId: account.id, created: true, ...tokens };
        });
    }

    /**
     * Who holds the credential, by the provider of that name. Throws `UNKNOWN_IDENTITY_PROVIDER`
     * when this server has none, and `INVALID_CREDENTIAL` when the provider refuses it. Neither
     * message repeats the credential.
     */
    private async verify(provider: string, credential: unknown): Promise<Subject> {
        const verifier = this.providers.get(provider);
        if (!verifier) {
            throw IdentityErrors.UNKNOWN_IDENTITY_PROVIDER(
                "this server has no identity provider of that name"
            );
        }

        // Only these two: an email is never kept.
        const { provider: verifiedBy, subject } = await verifier.verify(credential);
        if (verifiedBy !== provider) {
            throw new Error(`the identity provider "${provider}" names itself "${verifiedBy}"`);
        }

        return { provider, subject };
    }
}
