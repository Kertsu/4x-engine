import {
    CommonErrors,
    newDeletion,
    SessionRevoked,
    type AccountDeletion,
    type Clock,
    type UnitOfWork,
} from "@4x-engine/core";

import type { DomainEventBus, PublishingRepositories } from "../domain-event/domain-event-bus.js";
import type { SessionService } from "../session/session-service.js";

/** A deletion after a call that asks for one, and whether the call asked first. */
export type ScheduledDeletion = { deletion: AccountDeletion; created: boolean };

/**
 * Responsible for deleting accounts (see docs/content-pack/accounts.md#deleting-an-account): a
 * deletion is asked for, waits `graceDays`, and may be taken back until maintenance carries it
 * out.
 */
export class AccountDeletionService {
    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly domainEvents: DomainEventBus,
        private readonly sessions: SessionService,
        /** How many whole days a deletion waits; 0 for none. */
        private readonly graceDays: number
    ) {}

    /** The player's own `scheduleIn`, in a unit of work of its own. */
    schedule(accountId: string): Promise<ScheduledDeletion> {
        return this.domainEvents.run(this.unitOfWork, (repositories, domainEvents) =>
            this.scheduleIn({ ...repositories, domainEvents }, accountId, null)
        );
    }

    /**
     * Asks for the account's deletion in the caller's unit of work: it is carried out
     * `graceDays` from now, and revokes all the account's sessions (`deletion`) at once. Asked
     * for again, while one waits or after it was carried out, it keeps the first and changes
     * nothing. `actor` is the operator who asks, or null for the player. Like a ban, it locks the
     * account's row, then its sessions.
     *
     * Throws `NOT_FOUND` for an account that doesn't exist.
     */
    async scheduleIn(
        repositories: PublishingRepositories,
        accountId: string,
        actor: string | null
    ): Promise<ScheduledDeletion> {
        const account = await repositories.accounts.lockForSessions(accountId);
        if (!account) {
            throw CommonErrors.NOT_FOUND("no such account");
        }
        if (account.deletion) {
            return { deletion: account.deletion, created: false };
        }

        const deletion = newDeletion(this.clock.now(), this.graceDays, actor);
        await repositories.accounts.scheduleDeletion(accountId, deletion);
        await this.sessions.revokeSessions(repositories, {
            accountId,
            sessionIds: "all",
            reason: "deletion",
        });

        return { deletion, created: true };
    }

    /**
     * Takes back the account's deletion while it waits: from the commit on, maintenance leaves
     * the account as it is. Without one it changes nothing, so sending it twice is safe. Its
     * sessions stay as they are.
     *
     * Throws `SESSION_REVOKED` (`deletion`) when the deletion was carried out, as for any request
     * of the account from then on, and `NOT_FOUND` for an account that doesn't exist.
     */
    async cancel(accountId: string): Promise<void> {
        await this.unitOfWork.run(async ({ accounts }) => {
            const account = await accounts.lockForSessions(accountId);
            if (!account) {
                throw CommonErrors.NOT_FOUND("no such account");
            }
            if (account.deletedAt) {
                throw new SessionRevoked("deletion");
            }

            if (account.deletion) {
                await accounts.cancelDeletion(accountId);
            }
        });
    }
}
