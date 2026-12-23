import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    AllianceInviteErrors,
    createInvite,
    invitedReport,
    isPending,
    requireInviteRoom,
    requirePending,
    requirePermission,
    requireSameWorld,
    type AllianceInviteCursor,
    type Clock,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import type { PlayerActions } from "../action/player-actions.js";
import { admissionLockIds, admitBase, requireNoAlliance } from "../alliance/alliance-admissions.js";
import { lockAllianceOf } from "../alliance/alliance-lock.js";
import type { AllianceView } from "../alliance/alliance-view.js";
import { readAlliance } from "../alliance/read-alliance.js";
import { requireOwnedBase } from "../base/base-settlement.js";
import {
    toAllianceInvitesView,
    toAllianceInviteView,
    type AllianceInvitesView,
    type AllianceInviteView,
} from "./alliance-invite-view.js";

const INVITE_PAGE_SIZE = 50;

/**
 * Responsible for invites to join an alliance: sending and revoking them for the alliance, and
 * accepting and declining them for the base. Every change locks the base that is invited, after
 * the alliance if it needs that, so two changes of one invite never cross.
 *
 * Every operation on a base throws `NOT_FOUND` for a base the account doesn't own.
 */
export class AllianceInviteService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
    ) {}

    /** The invites the base has; none for a member of an alliance. */
    listInvites(
        accountId: string,
        baseId: string,
        after?: AllianceInviteCursor
    ): Promise<AllianceInvitesView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const invites = await repositories.allianceInvites.listOfBase(ownedId, {
                now: this.clock.now(),
                limit: INVITE_PAGE_SIZE + 1,
                after,
            });

            return toAllianceInvitesView(invites, INVITE_PAGE_SIZE, ({ allianceId }) => allianceId);
        });
    }

    /** The invites of the base's alliance, for any member. Throws `NOT_IN_ALLIANCE`. */
    listSentInvites(
        accountId: string,
        baseId: string,
        after?: AllianceInviteCursor
    ): Promise<AllianceInvitesView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const allianceId = await repositories.alliances.allianceOf(ownedId);
            if (!allianceId) {
                throw AllianceErrors.NOT_IN_ALLIANCE();
            }
            const invites = await repositories.allianceInvites.listOfAlliance(allianceId, {
                now: this.clock.now(),
                limit: INVITE_PAGE_SIZE + 1,
                after,
            });

            return toAllianceInvitesView(invites, INVITE_PAGE_SIZE, (invite) => invite.baseId);
        });
    }

    /**
     * A member with `invite` invites a base, to the lowest rank unless `rankId` names another (see
     * createInvite). The newest invite counts: it takes the place of one of the alliance that the
     * base still has, whoever sent that, and its report the place of the report before, so inviting
     * again and again pushes nothing out of an inbox. Publishes `alliance.invite-sent`. The other
     * base is locked, but neither settled nor saved.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED`, `UNKNOWN_RANK`, `UNKNOWN_BASE`, `WRONG_WORLD`,
     * `ALREADY_IN_ALLIANCE` and `INVITE_LIMIT_REACHED`.
     */
    sendInvite(
        accountId: string,
        baseId: string,
        target: { baseId: string; rankId?: string }
    ): Promise<AllianceInviteView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { accounts, alliances, allianceInvites, bases, reports, domainEvents } =
                repositories;
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await lockAllianceOf(repositories, ownedId);
            await bases.lockByIds([ownedId, target.baseId]);

            const now = this.clock.now();
            const invited = await bases.findIdentity(target.baseId);
            const invite = createInvite(
                this.pack,
                alliance,
                { byBaseId: ownedId, baseId: invited?.id ?? target.baseId, rankId: target.rankId },
                now
            );
            // Nobody plays the base of a deleted account, so nobody could answer.
            if (!invited || (await accounts.isDeleted(invited.accountId))) {
                throw AllianceInviteErrors.UNKNOWN_BASE();
            }
            requireSameWorld(alliance, invited.homeWorldId);
            await requireNoAlliance(alliances, invited.id);
            requireInviteRoom(
                this.pack,
                await allianceInvites.countOthers(alliance.id, invited.id, now)
            );

            const renewed = isPending(await allianceInvites.find(alliance.id, invited.id), now);
            await allianceInvites.save(invite);
            await reports.replace(
                { baseId: invited.id, report: invitedReport(randomUUID(), invite) },
                "allianceId"
            );
            domainEvents.publish("alliance.invite-sent", {
                allianceId: alliance.id,
                baseId: invited.id,
                byBaseId: ownedId,
                at: now,
                expiresAt: invite.expiresAt,
                renewed,
            });

            return toAllianceInviteView(invite);
        });
    }

    /**
     * A member with `invite` takes back a pending invite, whoever sent it. Publishes
     * `alliance.invite-ended`.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `UNKNOWN_INVITE`.
     */
    async revokeInvite(accountId: string, baseId: string, invitedBaseId: string): Promise<void> {
        await this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { allianceInvites, bases, domainEvents } = repositories;
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await lockAllianceOf(repositories, ownedId);
            requirePermission(this.pack, alliance, ownedId, "invite");
            await bases.lockByIds([ownedId, invitedBaseId]);

            const now = this.clock.now();
            const invite = await allianceInvites.find(alliance.id, invitedBaseId);
            requirePending(invite, now);
            await allianceInvites.delete(alliance.id, invite.baseId);
            domainEvents.publish("alliance.invite-ended", {
                allianceId: alliance.id,
                baseId: invite.baseId,
                reason: "revoked",
                at: now,
            });

            return null;
        });
    }

    /**
     * The base joins the alliance that invited it, whatever its join policy, at the rank of the
     * invite, or the lowest if the pack no longer has that one. A refusal keeps the invite.
     *
     * Throws `ALREADY_IN_ALLIANCE`, `UNKNOWN_INVITE`, `WRONG_WORLD`, `ALLIANCE_COOLDOWN`,
     * `ALLIANCE_FULL` and `RANK_FULL`.
     */
    acceptInvite(accountId: string, baseId: string, allianceId: string): Promise<AllianceView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { alliances, allianceInvites, bases, rallies } = repositories;
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await alliances.findByIdForUpdate(allianceId);
            if (!alliance) {
                throw AllianceInviteErrors.UNKNOWN_INVITE("no such alliance");
            }
            await bases.lockByIds(
                await admissionLockIds(rallies, alliance, ownedId, this.clock.now())
            );

            const now = this.clock.now();
            await requireNoAlliance(alliances, ownedId);
            const invite = await allianceInvites.find(alliance.id, ownedId);
            requirePending(invite, now);

            const joined = await admitBase(
                this.pack,
                repositories,
                { alliance, baseId: ownedId, joinedBy: "invite", rankId: invite.rankId },
                now
            );

            return readAlliance(this.pack, repositories, joined);
        });
    }

    /**
     * The base turns down a pending invite. Publishes `alliance.invite-ended`. Takes no lock on
     * the alliance: the invite only goes.
     *
     * Throws `UNKNOWN_INVITE`.
     */
    async declineInvite(accountId: string, baseId: string, allianceId: string): Promise<void> {
        await this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { allianceInvites, bases, domainEvents } = repositories;
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            await bases.lockByIds([ownedId]);

            const now = this.clock.now();
            const invite = await allianceInvites.find(allianceId, ownedId);
            requirePending(invite, now);
            await allianceInvites.delete(invite.allianceId, ownedId);
            domainEvents.publish("alliance.invite-ended", {
                allianceId: invite.allianceId,
                baseId: ownedId,
                reason: "declined",
                at: now,
            });

            return null;
        });
    }

    private async ownedBaseId(
        { bases }: Pick<Repositories, "bases">,
        accountId: string,
        baseId: string
    ): Promise<string> {
        return requireOwnedBase(await bases.findIdentity(baseId), accountId).id;
    }
}
