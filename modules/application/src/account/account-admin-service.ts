import { randomUUID } from "node:crypto";

import {
    AccountErrors,
    CommonErrors,
    isBanActive,
    isSameBan,
    liftedAt,
    type AccountBan,
    type Clock,
    type UnitOfWork,
} from "@4x-engine/core";

import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import { toIdentityViews } from "../identity/identity-view.js";
import type { SessionService } from "../session/session-service.js";
import { toAdminSessionView, type AdminAccountView } from "./account-admin-view.js";
import { toAccountBanView, type AccountBanView } from "./account-ban-view.js";

/** How many of an account's sessions its lookup shows, newest first. */
export const LOOKUP_SESSIONS = 100;

/** What an operator bans an account with. */
export type BanRequest = Pick<AccountBan, "until" | "reasonCode" | "note">;

/** The account's active ban after a ban call, and whether the call gave it. */
export type BanOutcome = { ban: AccountBanView; created: boolean };

/**
 * Responsible for what operators do to accounts. Each method takes the operator's name first, as
 * every admin use case does (#198).
 */
export class AccountAdminService {
    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly domainEvents: DomainEventBus,
        private readonly sessions: SessionService
    ) {}

    /**
     * Bans the account from now until `until`, or for good without it, and revokes all its
     * sessions (`ban`) in the same transaction: from the commit on, none of its tokens works, and
     * it can't sign in or refresh. Its bases stay as they are.
     *
     * An active ban that says the same, as when the call is sent twice, is answered as it is and
     * changes nothing. An active ban that says something else is replaced: it is lifted as the
     * new one starts, so the history shows both as they were.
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

            return { ban: toAccountBanView(ban), created: true };
        });
    }

    /**
     * Lifts the account's active ban, if it has one: it can sign in again at once. Its sessions
     * stay ended. A ban that ran out, or was lifted before, stays as it is, so sending this twice
     * changes nothing the second time.
     *
     * Throws `NOT_FOUND` for an account that doesn't exist.
     */
    async lift(_actor: string, accountId: string): Promise<void> {
        await this.unitOfWork.run(async ({ accounts, accountBans }) => {
            if (!(await accounts.lockForSessions(accountId))) {
                throw CommonErrors.NOT_FOUND("no such account");
            }

            const now = this.clock.now();
            const active = await accountBans.findActive(accountId, now);
            if (active) {
                await accountBans.lift(active.id, liftedAt(active, now));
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
}
