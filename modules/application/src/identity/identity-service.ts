import {
    IdentityErrors,
    IdentityInUse,
    RetryWork,
    SessionRevoked,
    type Clock,
    type ContentPack,
    type IdentityProvider,
    type Repositories,
    type UnitOfWork,
    type VerifiedIdentity,
} from "@4x-engine/core";

import type { NewAccountLimit } from "../account/new-account-limit.js";
import { createAccountIn } from "../account/new-account.js";
import type { ActionRepositories, PlayerActions } from "../action/player-actions.js";
import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import type { SessionService, SessionStart, SessionTokens } from "../session/session-service.js";
import { publicSummaryOf, toIdentityViews, type IdentitiesView } from "./identity-view.js";

/**
 * A signed-in player: the account, a new session's tokens, whether the account is new, and when
 * it is to be deleted (null: it isn't).
 */
export type SignedIn = SessionTokens & {
    accountId: string;
    created: boolean;
    deletesAt: Date | null;
};

/** A provider's subject, without anything else a provider said, such as an email. */
type Subject = Pick<VerifiedIdentity, "provider" | "subject">;

/** Responsible for the ways players sign in: signing in, and linking and unlinking identities. */
export class IdentityService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly domainEvents: DomainEventBus,
        private readonly actions: PlayerActions,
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
     * A new account uses up a place of `newAccounts`. The place is taken before the work starts,
     * and given back unless the sign-in created an account: when it signs in to a known one,
     * fails, or is refused. With no place left, a sign-in still signs in to a known account; it
     * reads the identity first, without a lock, and refuses an unknown one with `RATE_LIMITED`
     * before it locks or writes anything.
     *
     * Throws `UNKNOWN_IDENTITY_PROVIDER`, `INVALID_CREDENTIAL` and `IDENTITY_PROVIDER_UNAVAILABLE`
     * (see `verify`), then `RATE_LIMITED`, and `ACCOUNT_BANNED` for a banned account (from
     * `startIn`), whose place it gives back; it changes nothing then.
     */
    async signIn(
        provider: string,
        credential: unknown,
        session: SessionStart = {},
        newAccounts?: NewAccountLimit
    ): Promise<SignedIn> {
        const identity = await this.verify(provider, credential);
        let place = newAccounts?.take() ?? null;
        if (newAccounts && !place && !(await this.isKnown(identity))) {
            throw newAccounts.refusal();
        }

        // Only when it creates an account: it was known when read without a lock, and has been
        // unlinked since.
        const requirePlace = () => {
            if (newAccounts && !place) {
                place = newAccounts.take();
                if (!place) {
                    throw newAccounts.refusal();
                }
            }
        };
        try {
            const signedIn = await this.signInOrCreate(identity, session, requirePlace);
            if (!signedIn.created) {
                place?.release();
            }

            return signedIn;
        } catch (error) {
            place?.release();
            throw error;
        }
    }

    /**
     * Signs in to the identity's account, or creates one with it, after `requirePlace` has
     * returned.
     */
    private signInOrCreate(
        identity: Subject,
        session: SessionStart,
        requirePlace: () => void
    ): Promise<SignedIn> {
        return this.domainEvents.run(this.unitOfWork, async (plain, domainEvents) => {
            // With the publisher: a new session ends the account's others, with their event.
            const repositories = { ...plain, domainEvents };
            const now = this.clock.now();
            const accountId = await repositories.identities.findAccountId(
                identity.provider,
                identity.subject
            );
            if (accountId) {
                await this.lockOwner(repositories, identity, accountId);
                const started = await this.sessions.startIn(repositories, accountId, session);
                return { accountId, created: false, ...started };
            }
            requirePlace();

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
            const started = await this.sessions.startIn(repositories, account.id, session);

            return { accountId: account.id, created: true, ...started };
        });
    }

    /**
     * Links the credential's identity to the caller's account, and returns the account's
     * identities. Linking one the account has already changes nothing.
     *
     * Throws `UNKNOWN_IDENTITY_PROVIDER`, `INVALID_CREDENTIAL` and `IDENTITY_PROVIDER_UNAVAILABLE`
     * (see `verify`), `IDENTITY_IN_USE` with the other account's public summary when the identity
     * belongs to another account, `PROVIDER_ALREADY_LINKED` when the account has another identity
     * of the provider, and `SESSION_REVOKED` (`ban`, `deletion`) when the account is banned or
     * was deleted.
     */
    async link(accountId: string, provider: string, credential: unknown): Promise<IdentitiesView> {
        const identity = await this.verify(provider, credential);

        return this.actions.run(
            async (repositories) => {
                await this.lockUnbanned(repositories, accountId);
                await this.requireLinkable(repositories, identity, accountId);
                const linked = await repositories.identities.listByAccount(accountId);
                const mine = linked.find((entry) => entry.provider === identity.provider);
                if (mine?.subject === identity.subject) {
                    return { answer: this.viewOf(linked), saved: null };
                }
                if (mine) {
                    throw IdentityErrors.PROVIDER_ALREADY_LINKED(
                        "the account has an identity of this provider already"
                    );
                }

                const added = await repositories.identities.add({
                    ...identity,
                    accountId,
                    linkedAt: this.clock.now(),
                });
                if (!added) {
                    // Another account took it meanwhile; it waited for that one to commit.
                    await this.requireLinkable(repositories, identity, accountId);
                    throw new RetryWork();
                }

                return { answer: await this.identitiesOf(repositories, accountId), saved: null };
            },
            (repositories) => this.identitiesOf(repositories, accountId)
        );
    }

    /**
     * Removes the account's identity of the provider, and returns the identities left. An
     * account without identities can't sign in again once its sessions end.
     *
     * Throws `IDENTITY_NOT_LINKED` when the account has none of the provider, and `LAST_IDENTITY`
     * when it is the account's last one, unless `confirmed`, and `SESSION_REVOKED` (`ban`,
     * `deletion`) when the account is banned or was deleted.
     */
    unlink(accountId: string, provider: string, confirmed: boolean): Promise<IdentitiesView> {
        return this.actions.run(
            async (repositories) => {
                await this.lockUnbanned(repositories, accountId);
                const linked = await repositories.identities.listByAccount(accountId);
                if (!linked.some((entry) => entry.provider === provider)) {
                    throw IdentityErrors.IDENTITY_NOT_LINKED(
                        "the account has no identity of this provider"
                    );
                }
                if (linked.length === 1 && !confirmed) {
                    throw IdentityErrors.LAST_IDENTITY(
                        "the account couldn't sign in again: unlink with confirm=true"
                    );
                }

                await repositories.identities.remove(accountId, provider);
                const left = linked.filter((entry) => entry.provider !== provider);

                return { answer: this.viewOf(left), saved: null };
            },
            (repositories) => this.identitiesOf(repositories, accountId)
        );
    }

    /**
     * Who holds the credential, by the provider of that name. Throws `UNKNOWN_IDENTITY_PROVIDER`
     * when this server has none, `INVALID_CREDENTIAL` when the provider refuses it, and
     * `IDENTITY_PROVIDER_UNAVAILABLE` when the provider can't tell now, as when its keys can't be
     * fetched; each before any unit of work starts. No message repeats the credential.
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

    /** Whether the identity belongs to an account, by a read that waits for no lock. */
    private async isKnown(identity: Subject): Promise<boolean> {
        const accountId = await this.unitOfWork.runWithoutWorkLock(({ identities }) =>
            identities.findAccountId(identity.provider, identity.subject)
        );

        return accountId !== null;
    }

    /**
     * Locks the account the identity belonged to when it was read, and makes sure it still does:
     * an unlink, which holds the same lock, may have removed it meanwhile. Throws `RetryWork`
     * then, so the sign-in reads it again.
     */
    private async lockOwner(repositories: Repositories, identity: Subject, accountId: string) {
        await repositories.accounts.lockForIdentities(accountId);
        const owner = await repositories.identities.findAccountId(
            identity.provider,
            identity.subject
        );
        if (owner !== accountId) {
            throw new RetryWork();
        }
    }

    /**
     * Locks the caller's account for work on its identities. Throws `SESSION_REVOKED` with `ban`
     * when it is banned, and with `deletion` when it was deleted: a ban or a deletion that commits
     * while the caller's request waits for the lock has ended the session it came with, and that
     * is what each request of it gets from then on.
     */
    private async lockUnbanned(repositories: Repositories, accountId: string): Promise<void> {
        const account = await repositories.accounts.lockForIdentities(accountId);
        if (account?.deletedAt) {
            throw new SessionRevoked("deletion");
        }
        if (await repositories.accountBans.findActive(accountId, this.clock.now())) {
            throw new SessionRevoked("ban");
        }
    }

    /** Throws `IDENTITY_IN_USE` when the identity belongs to an account other than this one. */
    private async requireLinkable(
        repositories: ActionRepositories,
        identity: Subject,
        accountId: string
    ) {
        const owner = await repositories.identities.findAccountId(
            identity.provider,
            identity.subject
        );
        if (owner !== null && owner !== accountId) {
            throw new IdentityInUse(await publicSummaryOf(this.pack, repositories, owner));
        }
    }

    private async identitiesOf(
        { identities }: Pick<Repositories, "identities">,
        accountId: string
    ): Promise<IdentitiesView> {
        return this.viewOf(await identities.listByAccount(accountId));
    }

    private viewOf(identities: Parameters<typeof toIdentityViews>[0]): IdentitiesView {
        return { identities: toIdentityViews(identities) };
    }
}
