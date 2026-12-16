import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    approveRequest,
    changeAllianceIdentity,
    chargeIdentityChange,
    createAlliance,
    fileTagChangedReport,
    kickMember,
    leaveAlliance,
    recallReinforcement,
    requireCooldownOver,
    requireLeader,
    requireRequestTo,
    requireSameGroup,
    setDescription,
    setMemberRank,
    setMemberTitle,
    transferLeadership,
    type Alliance,
    type AllianceIdentityChanges,
    type Clock,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { toProfileView } from "../profile/profile-view.js";
import { membershipRallyBaseIds } from "../rally/rally-locks.js";
import {
    toAllianceView,
    toJoinRequestView,
    type AllianceView,
    type JoinRequestsView,
    type JoinRequestView,
    type MembershipView,
} from "./alliance-view.js";

/**
 * Responsible for alliances: founding, requests to join, leaving and kicking. Membership changes are dated
 * `now`, so replays of earlier arrivals keep the alliances they saw.
 *
 * Every operation on a base throws `NOT_FOUND` for a base the account doesn't own.
 */
export class AllianceService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /** Throws `UNKNOWN_ALLIANCE` for an alliance that doesn't exist. */
    getAlliance(allianceId: string): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const alliance = await repositories.alliances.findById(allianceId);
            if (!alliance) {
                throw AllianceErrors.UNKNOWN_ALLIANCE();
            }

            return this.allianceView(repositories, alliance);
        });
    }

    getMembership(accountId: string, baseId: string): Promise<MembershipView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const allianceId = await repositories.alliances.allianceOf(ownedId);
            const alliance = allianceId ? await repositories.alliances.findById(allianceId) : null;
            const request = await repositories.alliances.findRequest(ownedId);

            return {
                alliance: alliance && (await this.allianceView(repositories, alliance)),
                request: request && toJoinRequestView(request),
            };
        });
    }

    /**
     * Founds an alliance led by the base, in the base's current group (or none).
     *
     * Throws `ALREADY_IN_ALLIANCE` if it is in one, `ALLIANCE_COOLDOWN` while it waits out a past
     * stint, `INVALID_NAME` or `NAME_NOT_ALLOWED` for a blank or banned name, `INVALID_TAG` or
     * `TAG_NOT_ALLOWED` for a missing, malformed or banned tag (or any tag without pack tags), and
     * `NAME_TAKEN` or `TAG_TAKEN` when an alliance of its group has the name or tag, ignoring case.
     */
    createAlliance(
        accountId: string,
        baseId: string,
        identity: { name: string; tag?: string }
    ): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            await repositories.bases.lockByIds([ownedId]);
            if (await repositories.alliances.allianceOf(ownedId)) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            const now = this.clock.now();
            await this.requireCooldownOver(repositories, ownedId, now);
            const groupId = await repositories.bases.currentGroupOf(ownedId);

            const alliance = createAlliance(
                this.pack,
                { id: randomUUID(), ...identity, groupId },
                ownedId,
                now
            );
            await repositories.alliances.insert(alliance);

            return this.allianceView(repositories, alliance);
        });
    }

    /**
     * Asks to join an alliance, replacing the base's earlier request if it has one. Approval
     * needs no cooldown check: the base can't leave an alliance while its request waits, since
     * joining or founding one drops the request.
     *
     * Throws `UNKNOWN_ALLIANCE`, `ALREADY_IN_ALLIANCE` for a base in one, `WRONG_GROUP` for an
     * alliance outside the base's current group, and `ALLIANCE_COOLDOWN` while it waits out a
     * past stint.
     */
    requestToJoin(accountId: string, baseId: string, allianceId: string): Promise<JoinRequestView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = (await repositories.alliances.lockById(allianceId))
                ? await repositories.alliances.findById(allianceId)
                : null;
            if (!alliance) {
                throw AllianceErrors.UNKNOWN_ALLIANCE();
            }
            await repositories.bases.lockByIds([ownedId]);
            if (await repositories.alliances.allianceOf(ownedId)) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            requireSameGroup(alliance, await repositories.bases.currentGroupOf(ownedId));
            const now = this.clock.now();
            await this.requireCooldownOver(repositories, ownedId, now);

            const request = { baseId: ownedId, allianceId, requestedAt: now };
            await repositories.alliances.saveRequest(request);

            return toJoinRequestView(request);
        });
    }

    /** Withdraws the base's request. Throws `UNKNOWN_REQUEST` if it has none. */
    cancelRequest(accountId: string, baseId: string): Promise<MembershipView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            await repositories.bases.lockByIds([ownedId]);
            if (!(await repositories.alliances.deleteRequest(ownedId))) {
                throw AllianceErrors.UNKNOWN_REQUEST();
            }

            const allianceId = await repositories.alliances.allianceOf(ownedId);
            const alliance = allianceId ? await repositories.alliances.findById(allianceId) : null;

            return {
                alliance: alliance && (await this.allianceView(repositories, alliance)),
                request: null,
            };
        });
    }

    /** Requests to join the base's alliance. Throws `NOT_IN_ALLIANCE` for a base in none. */
    listRequests(accountId: string, baseId: string): Promise<JoinRequestsView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const allianceId = await repositories.alliances.allianceOf(ownedId);
            if (!allianceId) {
                throw AllianceErrors.NOT_IN_ALLIANCE();
            }

            return { requests: await this.requestViews(repositories, allianceId) };
        });
    }

    /**
     * A member with `approveRequests` admits a base that asked to join, under the alliance's lock so two approvals
     * can't pass the size cap together. A full alliance keeps the request; one from a base that
     * has since moved to another group is dropped.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED`, `UNKNOWN_REQUEST`, `WRONG_GROUP`,
     * `ALLIANCE_FULL` and `RANK_FULL`.
     */
    async approveRequest(
        accountId: string,
        baseId: string,
        requesterBaseId: string
    ): Promise<AllianceView> {
        const wrongGroup = Symbol();
        const outcome = await this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            const replayIds = await membershipRallyBaseIds(
                repositories.rallies,
                alliance.id,
                [requesterBaseId],
                this.clock.now()
            );
            await repositories.bases.lockByIds([ownedId, requesterBaseId, ...replayIds]);
            const request = await repositories.alliances.findRequest(requesterBaseId);
            requireRequestTo(this.pack, alliance, ownedId, request);
            const groupId = await repositories.bases.currentGroupOf(requesterBaseId);
            if (groupId !== alliance.groupId) {
                // Dropped and committed before the error, so the request doesn't linger.
                await repositories.alliances.deleteRequest(requesterBaseId);
                return wrongGroup;
            }

            const now = this.clock.now();
            const joined = approveRequest(this.pack, alliance, ownedId, request, now);
            await repositories.alliances.update(joined, now);

            return this.allianceView(repositories, joined);
        });
        if (outcome === wrongGroup) {
            throw AllianceErrors.WRONG_GROUP("the base has moved to another group");
        }

        return outcome;
    }

    /**
     * A member with `approveRequests` turns down a base's request; returns the requests left.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `UNKNOWN_REQUEST`.
     */
    rejectRequest(
        accountId: string,
        baseId: string,
        requesterBaseId: string
    ): Promise<JoinRequestsView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            await repositories.bases.lockByIds([ownedId, requesterBaseId]);
            const request = await repositories.alliances.findRequest(requesterBaseId);
            requireRequestTo(this.pack, alliance, ownedId, request);

            await repositories.alliances.deleteRequest(requesterBaseId);

            return { requests: await this.requestViews(repositories, alliance.id) };
        });
    }

    /**
     * Leaves the base's alliance; the last member out disbands it.
     *
     * Throws `NOT_IN_ALLIANCE` for a base in none.
     */
    async leaveAlliance(accountId: string, baseId: string): Promise<MembershipView> {
        return this.removeMembers(
            accountId,
            baseId,
            (alliance) => leaveAlliance(this.pack, alliance, baseId),
            () => ({ alliance: null, request: null })
        );
    }

    /**
     * A member with `kick` removes a lower-ranked member from the base's alliance.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `UNKNOWN_MEMBER`.
     */
    kickMember(accountId: string, baseId: string, memberBaseId: string): Promise<AllianceView> {
        return this.removeMembers(
            accountId,
            baseId,
            (alliance) => kickMember(this.pack, alliance, baseId, memberBaseId),
            (repositories, remaining) => this.allianceView(repositories, remaining)
        );
    }

    /**
     * The leader moves a member to a rank.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED`, `UNKNOWN_MEMBER`, `UNKNOWN_RANK` and `RANK_FULL`.
     */
    setMemberRank(
        accountId: string,
        baseId: string,
        memberBaseId: string,
        rankId: string
    ): Promise<AllianceView> {
        return this.changeAlliance(
            accountId,
            baseId,
            (alliance, ownedId) =>
                setMemberRank(this.pack, alliance, ownedId, memberBaseId, rankId),
            [memberBaseId]
        );
    }

    /**
     * The leader gives a member a title, or takes it away with null.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED`, `UNKNOWN_MEMBER`, `UNKNOWN_TITLE`, `RANK_TOO_LOW`
     * and `TITLE_FULL`.
     */
    setMemberTitle(
        accountId: string,
        baseId: string,
        memberBaseId: string,
        titleId: string | null
    ): Promise<AllianceView> {
        return this.changeAlliance(
            accountId,
            baseId,
            (alliance, ownedId) =>
                setMemberTitle(this.pack, alliance, ownedId, memberBaseId, titleId),
            [memberBaseId]
        );
    }

    /**
     * The leader hands the lead to another member.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `UNKNOWN_MEMBER`.
     */
    transferLeadership(
        accountId: string,
        baseId: string,
        memberBaseId: string
    ): Promise<AllianceView> {
        return this.changeAlliance(
            accountId,
            baseId,
            (alliance, ownedId) => transferLeadership(alliance, ownedId, memberBaseId),
            [memberBaseId]
        );
    }

    /**
     * The leader sets the alliance's description.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `DESCRIPTION_TOO_LONG`.
     */
    setDescription(accountId: string, baseId: string, description: string): Promise<AllianceView> {
        return this.changeAlliance(accountId, baseId, (alliance, ownedId) =>
            setDescription(alliance, ownedId, description)
        );
    }

    /**
     * The leader, or a rank with `editIdentity`, renames the alliance or changes its tag. Unchanged
     * values are a no-op. A change starts the pack's cooldown and the base pays its cost, once
     * for both fields; a tag change also scores `alliance.tagChanged` for the base and files a
     * report to every member. Locks the alliance, then the base and, for a tag change, every
     * member, in ascending id order.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED`, `IDENTITY_COOLDOWN`, `INVALID_NAME`,
     * `NAME_NOT_ALLOWED`, `INVALID_TAG`, `TAG_NOT_ALLOWED`, `NAME_TAKEN`, `TAG_TAKEN`,
     * `INSUFFICIENT_RESOURCES` and `INSUFFICIENT_ITEMS`.
     */
    changeIdentity(
        accountId: string,
        baseId: string,
        changes: AllianceIdentityChanges
    ): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const { alliances, bases } = repositories;
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            const retagged = changes.tag !== undefined && changes.tag !== alliance.tag;
            const memberIds = alliance.members.map((member) => member.baseId);
            await bases.lockByIds(retagged ? memberIds : [ownedId]);

            const now = this.clock.now();
            const changed = changeAllianceIdentity(this.pack, alliance, ownedId, changes, now);
            if (changed === alliance) {
                return this.allianceView(repositories, alliance);
            }
            await alliances.update(changed, now);

            const reportId = randomUUID();
            for (const memberId of retagged ? memberIds : [ownedId]) {
                let base = await settleBase(
                    this.pack,
                    repositories,
                    (await bases.findById(memberId))!,
                    now
                );
                if (memberId === ownedId) {
                    base = chargeIdentityChange(this.pack, base, alliance, changed, now);
                }
                if (retagged) {
                    base = fileTagChangedReport(base, {
                        reportId,
                        alliance: changed,
                        oldTag: alliance.tag,
                        byBaseId: ownedId,
                        at: now,
                    });
                }
                await bases.update(base);
            }

            return this.allianceView(repositories, changed);
        });
    }

    /**
     * The leader disbands the alliance at once: every stint ends now, so every member waits out
     * the cooldown, and every request to it goes.
     *
     * Throws `NOT_IN_ALLIANCE` and `NOT_PERMITTED`.
     */
    disbandAlliance(accountId: string, baseId: string): Promise<MembershipView> {
        return this.removeMembers(
            accountId,
            baseId,
            (alliance) => {
                requireLeader(alliance, baseId);
                return null;
            },
            () => ({ alliance: null, request: null })
        );
    }

    private async removeMembers<Remaining extends Alliance | null, Result>(
        accountId: string,
        baseId: string,
        change: (alliance: Alliance) => Remaining,
        result: (repositories: Repositories, remaining: Remaining) => Result | Promise<Result>
    ): Promise<Result> {
        const retry = Symbol();
        for (;;) {
            const outcome = await this.unitOfWork.run(async (repositories) => {
                const { bases, reinforcements, alliances } = repositories;
                const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
                const alliance = await this.getLockedAllianceOf(repositories, ownedId);
                const remaining = change(alliance);
                const kept = new Set(remaining?.members.map((member) => member.baseId));
                const departed = alliance.members
                    .map((member) => member.baseId)
                    .filter((id) => !kept.has(id));
                const replayIds = await membershipRallyBaseIds(
                    repositories.rallies,
                    alliance.id,
                    departed,
                    this.clock.now()
                );
                const planned = await reinforcements.activeInvolving(departed);
                await bases.lockByIds([
                    ownedId,
                    ...departed,
                    ...replayIds,
                    ...(remaining && remaining.leaderBaseId !== alliance.leaderBaseId
                        ? [remaining.leaderBaseId]
                        : []),
                    ...planned.flatMap(({ senderBaseId, hostBaseId }) => [
                        senderBaseId,
                        hostBaseId,
                    ]),
                ]);

                const active = await reinforcements.activeInvolving(departed);
                const plannedIds = new Set(planned.map(({ id }) => id));
                if (
                    active.length !== plannedIds.size ||
                    active.some(({ id }) => !plannedIds.has(id))
                ) {
                    return retry;
                }

                const now = this.clock.now();
                for (const row of active) {
                    await reinforcements.recall(recallReinforcement(row, now));
                }
                if (remaining) {
                    await alliances.update(remaining, now);
                } else {
                    await alliances.remove(alliance.id, now);
                }
                return result(repositories, remaining);
            });
            if (outcome !== retry) {
                return outcome;
            }
        }
    }

    /** Applies `change` to the base's locked alliance and saves it. */
    private changeAlliance(
        accountId: string,
        baseId: string,
        change: (alliance: Alliance, ownedId: string) => Alliance,
        lockAlso: ReadonlyArray<string> = []
    ): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            await repositories.bases.lockByIds([ownedId, ...lockAlso]);
            const changed = change(alliance, ownedId);
            const now = this.clock.now();
            await repositories.alliances.update(changed, now);

            return this.allianceView(repositories, changed);
        });
    }

    private async allianceView(
        repositories: Repositories,
        alliance: Alliance
    ): Promise<AllianceView> {
        const rows = await repositories.bases.profilesByIds(
            alliance.members.map(({ baseId }) => baseId)
        );
        return toAllianceView(
            alliance,
            new Map(rows.map((base) => [base.id, toProfileView(this.pack, base, alliance.tag)]))
        );
    }

    private async requireCooldownOver(repositories: Repositories, baseId: string, now: Date) {
        const history = await repositories.alliances.memberships([baseId]);
        requireCooldownOver(this.pack, history, baseId, now);
    }

    private async requestViews(
        repositories: Repositories,
        allianceId: string
    ): Promise<Array<JoinRequestView>> {
        return (await repositories.alliances.requestsTo(allianceId)).map(toJoinRequestView);
    }

    private async ownedBaseId(
        repositories: Repositories,
        accountId: string,
        baseId: string
    ): Promise<string> {
        return requireOwnedBase(await repositories.bases.findIdentity(baseId), accountId).id;
    }

    /** The base's alliance, locked. Throws `NOT_IN_ALLIANCE` if it has none. */
    private async getLockedAllianceOf(
        repositories: Repositories,
        baseId: string
    ): Promise<Alliance> {
        const allianceId = await repositories.alliances.allianceOf(baseId);
        const alliance = allianceId
            ? await repositories.alliances.findByIdForUpdate(allianceId)
            : null;

        if (!alliance?.members.some((member) => member.baseId === baseId)) {
            throw AllianceErrors.NOT_IN_ALLIANCE();
        }

        return alliance;
    }
}
