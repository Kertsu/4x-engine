import { randomUUID } from "node:crypto";

import {
    AccountErrors,
    CommonErrors,
    isBanActive,
    isSameBan,
    liftedAt,
    type AccountBan,
    type Clock,
    type RefundCursor,
    type UnitOfWork,
} from "@4x-engine/core";

import { recordAdminWrite } from "../admin/admin-audit.js";
import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import { toIdentityViews } from "../identity/identity-view.js";
import type { SessionService } from "../session/session-service.js";
import { toAdminSessionView, toDeletionView, type AdminAccountView } from "./account-admin-view.js";
import { toAccountBanView, type AccountBanView } from "./account-ban-view.js";
import type { AccountDeletionService, ScheduledDeletion } from "./account-deletion-service.js";

/** How many of an account's sessions its lookup shows, newest first. */
export const LOOKUP_SESSIONS = 100;

/** How many accounts a page of the refund list has. */
export const REFUND_PAGE_SIZE = 50;

/** One page of accounts by their refunds, and where the next starts (null: none). */
export type RefundPage = {
    accounts: Array<{ id: string; createdAt: string; refundCount: number }>;
    next: RefundCursor | null;
};

/** What an operator bans an account with. */
export type BanRequest = Pick<AccountBan, "until" | "reasonCode" | "note">;

/** The account's active ban after a ban call, and whether the call gave it. */
export type BanOutcome = { ban: AccountBanView; created: boolean };

/**
 * Responsible for what operators do to accounts. Each method takes the operator's name first, as
 * every admin use case does (#198), and records what it changed with it.
 */
export class AccountAdminService {
    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly domainEvents: DomainEventBus,
        private readonly sessions: SessionService,
        private readonly deletions: AccountDeletionService
    ) {}

    /**
     * Asks for the account's deletion for its player, as a support request or the game's web
     * form does, with the operator's name: as the player's own request (see
     * `AccountDeletionService.scheduleIn`), it waits its grace days and revokes all the account's
     * sessions. Asked for again, it keeps the first and records nothing. Throws `NOT_FOUND` for an
     * account that doesn't exist.
     */
    scheduleDeletion(actor: string, accountId: string): Promise<ScheduledDeletion> {
        return this.domainEvents.run(this.unitOfWork, async (repositories, domainEvents) => {
            const scheduled = await this.deletions.scheduleIn(
                { ...repositories, domainEvents },
                accountId,
                actor
            );
            if (scheduled.created) {
                const { requestedAt, deletesAt } = scheduled.deletion;
                await recordAdminWrite(repositories, {
                    at: requestedAt,
                    actor,
                    action: "account.deletion.schedule",
                    targetId: accountId,
                    details: { deletesAt: deletesAt.toISOString() },
                });
            }

            return scheduled;
        });
    }

    /**
     * Bans the account from now until `until`, or for good without it, and revokes all its
     * sessions (`ban`) in the same transaction: from the commit on, none of its tokens works, and
     * it can't sign in or refresh. Its bases stay as they are.
     *
     * An active ban that says the same, as when the call is sent twice, is answered as it is and
     * changes and records nothing. An active ban that says something else is replaced: it is lifted
     * as the new one starts, so the history shows both as they were.
     *
     * It locks the account's row, then its sessions: a sign-in, which takes the same lock, either
     * starts its session before and has it revoked, or waits and is refused.
     *
     * Throws `BAN_ENDS_IN_PAST` when `until` isn't after now, and `NOT_FOUND` for an account that
     * doesn't exist.
     */
    async ban(actor: string, accountId: string, request: BanRequest): Promise<BanOutcome> {
        return this.domainEvents.run(this.unitOfWork, async (repositories, domainEvents) => {
            const now = this.clock.now();
            if (request.until && request.until <= now) {
                throw AccountErrors.BAN_ENDS_IN_PAST("a ban's until must be after now");
            }
            if (!(await repositories.accounts.lockForSessions(accountId))) {
                throw CommonErrors.NOT_FOUND("no such account");
            }

            const active = await repositories.accountBans.findActive(accountId, now);
            if (active && isSameBan(active, request)) {
                return { ban: toAccountBanView(active), created: false };
            }

            if (active) {
                await repositories.accountBans.lift(active.id, liftedAt(active, now));
            }
            const ban = {
                ...request,
                id: randomUUID(),
                accountId,
                from: now,
                actor,
                liftedAt: null,
            };
            await repositories.accountBans.add(ban);
            await this.sessions.revokeSessions(
                { ...repositories, domainEvents },
                { accountId, sessionIds: "all", reason: "ban" }
            );
            await recordAdminWrite(repositories, {
                at: now,
                actor,
                action: "account.ban",
                targetId: accountId,
                details: { before: active && banDetails(active), after: banDetails(ban) },
            });

            return { ban: toAccountBanView(ban), created: true };
        });
    }

    /**
     * Lifts the account's active ban, if it has one: it can sign in again at once. Its sessions
     * stay ended. A ban that ran out, or was lifted before, stays as it is, so sending this twice
     * changes nothing the second time, and only what lifted one is recorded.
     *
     * Throws `NOT_FOUND` for an account that doesn't exist.
     */
    async lift(actor: string, accountId: string): Promise<void> {
        await this.unitOfWork.run(async ({ accounts, accountBans, adminAudit }) => {
            if (!(await accounts.lockForSessions(accountId))) {
                throw CommonErrors.NOT_FOUND("no such account");
            }

            const now = this.clock.now();
            const active = await accountBans.findActive(accountId, now);
            if (active) {
                await accountBans.lift(active.id, liftedAt(active, now));
                await recordAdminWrite(
                    { adminAudit },
                    {
                        at: now,
                        actor,
                        action: "account.lift",
                        targetId: accountId,
                        details: { before: banDetails(active), after: null },
                    }
                );
            }
        });
    }

    /**
     * The account as an operator sees it (`AdminAccountView`): its bases in every world, its
     * identities by provider only, its newest LOOKUP_SESSIONS sessions, and its bans, newest
     * first. Reads only. Throws `NOT_FOUND` for an account that doesn't exist.
     */
    async lookUp(accountId: string): Promise<AdminAccountView> {
        const found = await this.unitOfWork.run(
            async ({ accounts, accountBans, bases, identities, sessions }) => ({
                account: await accounts.findById(accountId),
                bases: await bases.listByAccount(accountId),
                identities: await identities.listByAccount(accountId),
                sessions: await sessions.listByAccount(accountId, LOOKUP_SESSIONS),
                bans: await accountBans.listByAccount(accountId),
            })
        );
        if (!found.account) {
            throw CommonErrors.NOT_FOUND("no such account");
        }

        const now = this.clock.now();
        const active = found.bans.find((ban) => isBanActive(ban, now));
        return {
            id: found.account.id,
            createdAt: found.account.createdAt.toISOString(),
            refundCount: found.account.refundCount,
            deletion: toDeletionView(found.account),
            ban: active ? toAccountBanView(active) : null,
            bases: found.bases.map(({ base, world }) => ({
                id: base.id,
                name: base.profile.name,
                world: { id: world.id, number: world.number, name: world.name },
            })),
            identities: toIdentityViews(found.identities),
            sessions: found.sessions.map(toAdminSessionView),
            bans: found.bans.map(toAccountBanView),
        };
    }

    /**
     * The accounts with at least `minRefunds` (1 or more) refunds, most first, REFUND_PAGE_SIZE a
     * page, from after `after`, the `next` of the page before. Of equal counts, the highest id
     * comes first, so pages go on across equal counts. Counts only grow, so an account that gets
     * a refund while an operator pages on never comes twice; one that gets one ahead of the
     * page may be missed until the list is read again.
     */
    async listByRefunds(minRefunds: number, after: RefundCursor | null): Promise<RefundPage> {
        const found = await this.unitOfWork.run(({ accounts }) =>
            accounts.listByRefunds({ minRefunds, after, limit: REFUND_PAGE_SIZE + 1 })
        );

        const page = found.slice(0, REFUND_PAGE_SIZE);
        const last = page.at(-1);
        return {
            accounts: page.map(({ id, createdAt, refundCount }) => ({
                id,
                createdAt: createdAt.toISOString(),
                refundCount,
            })),
            next:
                found.length > REFUND_PAGE_SIZE && last
                    ? { refundCount: last.refundCount, id: last.id }
                    : null,
        };
    }
}

/**
 * What the record of an operator's change says of a ban. Not its note, which may name the player
 * and is only in the ban itself.
 */
function banDetails({ id, until, reasonCode }: AccountBan) {
    return { banId: id, until: until?.toISOString() ?? null, reasonCode };
}
