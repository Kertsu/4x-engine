import { randomUUID } from "node:crypto";

import {
    addMilliseconds,
    ArrivalPending,
    chatChannelKey,
    CommonErrors,
    defaultBaseName,
    isDeletionDue,
    leaveAlliance,
    MAX_CLOCK_DIFFERENCE_MS,
    newDeletion,
    RetryWork,
    SessionRevoked,
    type AccountDeletion,
    type Alliance,
    type Clock,
    type ContentPack,
    type DueDeletion,
    type RandomSource,
    type UnitOfWork,
} from "@4x-engine/core";

import {
    completeDeparture,
    planDeparture,
    type Departure,
} from "../alliance/alliance-departures.js";
import { settleBase } from "../base/base-settlement.js";
import type { DomainEventBus, PublishingRepositories } from "../domain-event/domain-event-bus.js";
import type { PickProfileName } from "../profile/profile-name-retry.js";
import {
    resetToFallbackName,
    saveNamed,
    withAvailableProfileNames,
} from "../profile/profile-reset.js";
import type { SessionService } from "../session/session-service.js";

/** A deletion after a call that asks for one, and whether the call asked first. */
export type ScheduledDeletion = { deletion: AccountDeletion; created: boolean };

/** What a pass over the due deletions did. */
export type DeletionCounts = {
    /** Accounts whose deletion it carried out. */
    deletedAccounts: number;
    /** Accounts whose deletion failed; the next pass tries them again. */
    failedAccountDeletions: number;
    /**
     * Bases whose account's deletion failed because an arrival involving them can't be processed
     * now (see docs/arrivals.md#catch-up): the next pass tries again.
     */
    pendingBases: Array<string>;
};

/** How many due deletions one read lists. */
const DUE_PAGE_SIZE = 100;

/** The account's deletion isn't due any more: it was taken back, or carried out meanwhile. */
class NotDue extends Error {
    constructor() {
        super("the deletion isn't due");
    }
}

/** A base of the account was founded while the deletion planned: it plans again. */
class BasesChanged extends Error {
    constructor() {
        super("the account's bases changed");
    }
}

/**
 * Responsible for deleting accounts (see docs/content-pack/accounts.md#deleting-an-account): a
 * deletion is asked for, waits `graceDays`, and may be taken back until maintenance carries it
 * out.
 */
export class AccountDeletionService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly random: RandomSource,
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

    /**
     * Carries out every deletion that is due (see `isDeletionDue`), one account at a time, each in
     * a transaction of its own (see `deleteAccount`), earliest first. One that fails is counted,
     * and stays due for the next pass; the others go on. A base held up by an arrival that can't
     * be processed now is named in `pendingBases`. Once `signal` is aborted, it throws its reason
     * before the next account.
     */
    async deleteDue(signal?: AbortSignal): Promise<DeletionCounts> {
        const counts: DeletionCounts = {
            deletedAccounts: 0,
            failedAccountDeletions: 0,
            pendingBases: [],
        };
        // Due by every server's clock: the latest date this one may delete at.
        const dueBy = addMilliseconds(this.clock.now(), -MAX_CLOCK_DIFFERENCE_MS);
        let after: DueDeletion | null = null;

        for (;;) {
            signal?.throwIfAborted();
            const page = await this.unitOfWork.run(({ accounts }) =>
                accounts.listDueForDeletion({ dueBy, after, limit: DUE_PAGE_SIZE })
            );
            for (const due of page) {
                signal?.throwIfAborted();
                try {
                    counts.deletedAccounts += (await this.deleteAccount(due.id)) ? 1 : 0;
                } catch (error) {
                    counts.failedAccountDeletions += 1;
                    if (error instanceof ArrivalPending && error.baseId) {
                        counts.pendingBases.push(error.baseId);
                    }
                }
            }
            if (page.length < DUE_PAGE_SIZE) {
                return counts;
            }
            after = page.at(-1)!;
        }
    }

    /**
     * Carries out the account's deletion, if it is still due, in one transaction: a failure or a
     * crash leaves all of it for the next pass. Each of its bases leaves its alliance by the rules
     * of a player's leave, loses its request to join one and the invites it has, and gets its
     * fallback name, as an operator's reset gives it, in its chat messages too, and loses the
     * names it had before, its commanders and its notification settings. Then its sessions end
     * (`deletion`) and go, with their push devices, its identities and its action keys. Last, the
     * direct threads of its bases go whose other account is deleted too, and the marks of what its
     * bases have read in chat, and after them, right before the commit, the pushes about its bases.
     * The bases stay on their maps. Returns whether it deleted the account.
     *
     * It takes the locks in their order: the alliances of its bases, by id, then its bases and
     * those the departures need, then their fallback names by world number, the account (also
     * locked by sign-in, link and cancel), its sessions, its bases' direct threads, by key, the
     * channels of the alliances that disband, by key, the marks, by channel key, and the pushes, by
     * source key, with those that its events ask for. A cancel that comes first wins.
     *
     * It has the long limits of maintenance: how long it takes grows with what its bases wrote in
     * chat, and one that hits a limit would hit it again in every pass.
     */
    private async deleteAccount(accountId: string): Promise<boolean> {
        const longWork: Pick<UnitOfWork, "run"> = {
            run: (work) => this.unitOfWork.runLong(work),
        };
        for (;;) {
            const baseWorlds = await this.unitOfWork.run(
                async ({ bases }) =>
                    new Map(
                        (await bases.listByAccount(accountId)).map(({ base, world }) => [
                            base.id,
                            world.id,
                        ])
                    )
            );
            try {
                return await withAvailableProfileNames(
                    this.pack.profile,
                    [...baseWorlds.keys()],
                    this.random,
                    (picks) =>
                        this.domainEvents.run(longWork, (repositories, domainEvents) =>
                            this.deleteIn(
                                { ...repositories, domainEvents },
                                accountId,
                                baseWorlds,
                                picks
                            )
                        )
                );
            } catch (error) {
                if (error instanceof NotDue) {
                    return false;
                }
                if (!(error instanceof BasesChanged)) {
                    throw error;
                }
            }
        }
    }

    /** The deletion of `deleteAccount`, with a pick of a name for each base it knew of. */
    private async deleteIn(
        repositories: PublishingRepositories,
        accountId: string,
        baseWorlds: ReadonlyMap<string, string>,
        picks: ReadonlyMap<string, PickProfileName>
    ): Promise<true> {
        const { accounts, alliances, allianceInvites, bases, chat } = repositories;
        const baseIds = [...baseWorlds.keys()];
        const { membership, departures } = await this.planDepartures(repositories, baseIds);
        const settledTo = await bases.lockByIds([
            ...baseIds,
            ...departures.flatMap(({ lockIds }) => lockIds),
        ]);
        // Every change of a base's alliance locks the base: what it is now, it stays.
        for (const baseId of baseIds) {
            if ((await alliances.allianceOf(baseId)) !== (membership.get(baseId) ?? null)) {
                throw new RetryWork();
            }
        }

        // A founding takes its name lock before its insert takes an account reference lock.
        // Take the same name locks before the account, in the world order of listByAccount.
        for (const [baseId, homeWorldId] of baseWorlds) {
            await bases.lockName(homeWorldId, defaultBaseName(this.pack.profile, baseId));
        }

        const account = await accounts.lockForDeletion(accountId);
        const now = this.clock.now();
        if (!account?.deletion || account.deletedAt || !isDeletionDue(account.deletion, now)) {
            throw new NotDue();
        }
        // Only a founding can add one; it committed before the lock, or waits for the commit.
        const current = await this.baseIdsIn(repositories, accountId);
        if (current.length !== baseIds.length || current.some((id) => !picks.has(id))) {
            throw new BasesChanged();
        }

        for (const departure of departures) {
            await completeDeparture(this.pack, repositories, departure, settledTo, now);
        }
        await allianceInvites.deleteOfBases(baseIds);
        const names = new Map<string, string>();
        for (const baseId of baseIds) {
            const askedId = await alliances.deleteRequest(baseId);
            if (askedId) {
                repositories.domainEvents.publish("alliance.request-ended", {
                    allianceId: askedId,
                    baseId,
                });
            }
            const base = await settleBase(
                this.pack,
                repositories,
                (await bases.findByIdForUpdate(baseId))!,
                now
            );
            const renamed = await resetToFallbackName(this.pack, bases, base, now, {
                reportId: randomUUID(),
                pick: picks.get(baseId)!,
            });
            await saveNamed(bases, renamed);
            names.set(baseId, renamed.profile.name);
        }
        // Once every base is saved, as this may take long: an arrival of a base that falls due
        // before the base is loaded has the whole deletion start again.
        for (const [baseId, name] of names) {
            await chat.renameAuthor(baseId, name);
        }
        await bases.forgetProfileHistory(baseIds);
        await bases.deleteCommanders(baseIds);

        await repositories.notifications.deleteSettings(baseIds);

        // Through the one way sessions end, so their devices and live connections hear of it.
        await this.sessions.revokeSessions(repositories, {
            accountId,
            sessionIds: "all",
            reason: "deletion",
        });
        // The push devices they registered go with them (on delete cascade).
        await repositories.sessions.deleteAll(accountId);
        await repositories.identities.removeAll(accountId);
        await repositories.actionKeys.deleteByAccount(accountId);
        await accounts.markDeleted(accountId, now);
        // Last: it reads that this account is deleted, and two deletions take turns on the threads
        // they share only from here to the commit.
        await chat.deleteUnreadableThreads(baseIds);
        // With the marks of the alliances that disband, whose channels go in a listener after this.
        await chat.deleteMarks({
            baseIds,
            channelKeys: departures
                .filter(({ remaining }) => !remaining)
                .map(({ alliance }) =>
                    chatChannelKey({ kind: "alliance", allianceId: alliance.id })
                ),
        });
        // The pushes about its bases go before the commit, with those its events ask for.
        repositories.domainEvents.publish("account.deleted", { accountId, baseIds });
        return true;
    }

    /**
     * The alliance of each base that is in one, and the departures of the bases from them, each
     * alliance locked, by id, as the leave of each base would make them. Throws `RetryWork` when
     * a base had left its alliance by the time it was locked.
     */
    private async planDepartures(
        repositories: PublishingRepositories,
        baseIds: ReadonlyArray<string>
    ): Promise<{ membership: ReadonlyMap<string, string>; departures: Array<Departure> }> {
        const { alliances } = repositories;
        const membership = new Map<string, string>();
        for (const baseId of baseIds) {
            const allianceId = await alliances.allianceOf(baseId);
            if (allianceId) {
                membership.set(baseId, allianceId);
            }
        }

        const departures: Array<Departure> = [];
        for (const allianceId of [...new Set(membership.values())].toSorted()) {
            const alliance = await alliances.findByIdForUpdate(allianceId);
            if (!alliance) {
                throw new RetryWork();
            }
            // One base at most: an alliance has the bases of one world, and an account one there.
            let remaining: Alliance | null = alliance;
            for (const baseId of baseIds.filter((id) => membership.get(id) === allianceId)) {
                if (!remaining?.members.some((member) => member.baseId === baseId)) {
                    throw new RetryWork();
                }
                remaining = leaveAlliance(this.pack, remaining, baseId);
            }
            departures.push(await planDeparture(repositories, alliance, remaining));
        }

        return { membership, departures };
    }

    private async baseIdsIn(
        { bases }: Pick<PublishingRepositories, "bases">,
        accountId: string
    ): Promise<Array<string>> {
        return (await bases.listByAccount(accountId)).map(({ base }) => base.id);
    }
}
