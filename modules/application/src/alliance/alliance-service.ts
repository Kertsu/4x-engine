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

import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import { toProfileView } from "../profile/profile-view.js";
import { membershipRallyColonyIds } from "../rally/rally-locks.js";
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
 * Every operation on a colony throws `NOT_FOUND` for a colony the account doesn't own.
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

    getMembership(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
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
     * Founds an alliance led by the colony, in the colony's current group (or none).
     *
     * Throws `ALREADY_IN_ALLIANCE` if it is in one, `ALLIANCE_COOLDOWN` while it waits out a past
     * stint, `INVALID_NAME` or `NAME_NOT_ALLOWED` for a blank or banned name, `INVALID_TAG` or
     * `TAG_NOT_ALLOWED` for a missing, malformed or banned tag (or any tag without pack tags), and
     * `NAME_TAKEN` or `TAG_TAKEN` when an alliance of its group has the name or tag, ignoring case.
     */
    createAlliance(
        accountId: string,
        colonyId: string,
        identity: { name: string; tag?: string }
    ): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            await repositories.colonies.lockByIds([ownedId]);
            if (await repositories.alliances.allianceOf(ownedId)) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            const now = this.clock.now();
            await this.requireCooldownOver(repositories, ownedId, now);
            const groupId = await repositories.colonies.currentGroupOf(ownedId);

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
     * Asks to join an alliance, replacing the colony's earlier request if it has one. Approval
     * needs no cooldown check: the colony can't leave an alliance while its request waits, since
     * joining or founding one drops the request.
     *
     * Throws `UNKNOWN_ALLIANCE`, `ALREADY_IN_ALLIANCE` for a colony in one, `WRONG_GROUP` for an
     * alliance outside the colony's current group, and `ALLIANCE_COOLDOWN` while it waits out a
     * past stint.
     */
    requestToJoin(
        accountId: string,
        colonyId: string,
        allianceId: string
    ): Promise<JoinRequestView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = (await repositories.alliances.lockById(allianceId))
                ? await repositories.alliances.findById(allianceId)
                : null;
            if (!alliance) {
                throw AllianceErrors.UNKNOWN_ALLIANCE();
            }
            await repositories.colonies.lockByIds([ownedId]);
            if (await repositories.alliances.allianceOf(ownedId)) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            requireSameGroup(alliance, await repositories.colonies.currentGroupOf(ownedId));
            const now = this.clock.now();
            await this.requireCooldownOver(repositories, ownedId, now);

            const request = { colonyId: ownedId, allianceId, requestedAt: now };
            await repositories.alliances.saveRequest(request);

            return toJoinRequestView(request);
        });
    }

    /** Withdraws the colony's request. Throws `UNKNOWN_REQUEST` if it has none. */
    cancelRequest(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            await repositories.colonies.lockByIds([ownedId]);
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

    /** Requests to join the colony's alliance. Throws `NOT_IN_ALLIANCE` for a colony in none. */
    listRequests(accountId: string, colonyId: string): Promise<JoinRequestsView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const allianceId = await repositories.alliances.allianceOf(ownedId);
            if (!allianceId) {
                throw AllianceErrors.NOT_IN_ALLIANCE();
            }

            return { requests: await this.requestViews(repositories, allianceId) };
        });
    }

    /**
     * A member with `approveRequests` admits a colony that asked to join, under the alliance's lock so two approvals
     * can't pass the size cap together. A full alliance keeps the request; one from a colony that
     * has since moved to another group is dropped.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED`, `UNKNOWN_REQUEST`, `WRONG_GROUP`,
     * `ALLIANCE_FULL` and `RANK_FULL`.
     */
    async approveRequest(
        accountId: string,
        colonyId: string,
        requesterColonyId: string
    ): Promise<AllianceView> {
        const wrongGroup = Symbol();
        const outcome = await this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            const replayIds = await membershipRallyColonyIds(
                repositories.rallies,
                alliance.id,
                [requesterColonyId],
                this.clock.now()
            );
            await repositories.colonies.lockByIds([ownedId, requesterColonyId, ...replayIds]);
            const request = await repositories.alliances.findRequest(requesterColonyId);
            requireRequestTo(this.pack, alliance, ownedId, request);
            const groupId = await repositories.colonies.currentGroupOf(requesterColonyId);
            if (groupId !== alliance.groupId) {
                // Dropped and committed before the error, so the request doesn't linger.
                await repositories.alliances.deleteRequest(requesterColonyId);
                return wrongGroup;
            }

            const now = this.clock.now();
            const joined = approveRequest(this.pack, alliance, ownedId, request, now);
            await repositories.alliances.update(joined, now);

            return this.allianceView(repositories, joined);
        });
        if (outcome === wrongGroup) {
            throw AllianceErrors.WRONG_GROUP("the colony has moved to another group");
        }

        return outcome;
    }

    /**
     * A member with `approveRequests` turns down a colony's request; returns the requests left.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `UNKNOWN_REQUEST`.
     */
    rejectRequest(
        accountId: string,
        colonyId: string,
        requesterColonyId: string
    ): Promise<JoinRequestsView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            await repositories.colonies.lockByIds([ownedId, requesterColonyId]);
            const request = await repositories.alliances.findRequest(requesterColonyId);
            requireRequestTo(this.pack, alliance, ownedId, request);

            await repositories.alliances.deleteRequest(requesterColonyId);

            return { requests: await this.requestViews(repositories, alliance.id) };
        });
    }

    /**
     * Leaves the colony's alliance; the last member out disbands it.
     *
     * Throws `NOT_IN_ALLIANCE` for a colony in none.
     */
    async leaveAlliance(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.removeMembers(
            accountId,
            colonyId,
            (alliance) => leaveAlliance(this.pack, alliance, colonyId),
            () => ({ alliance: null, request: null })
        );
    }

    /**
     * A member with `kick` removes a lower-ranked member from the colony's alliance.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `UNKNOWN_MEMBER`.
     */
    kickMember(accountId: string, colonyId: string, memberColonyId: string): Promise<AllianceView> {
        return this.removeMembers(
            accountId,
            colonyId,
            (alliance) => kickMember(this.pack, alliance, colonyId, memberColonyId),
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
        colonyId: string,
        memberColonyId: string,
        rankId: string
    ): Promise<AllianceView> {
        return this.changeAlliance(
            accountId,
            colonyId,
            (alliance, ownedId) =>
                setMemberRank(this.pack, alliance, ownedId, memberColonyId, rankId),
            [memberColonyId]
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
        colonyId: string,
        memberColonyId: string,
        titleId: string | null
    ): Promise<AllianceView> {
        return this.changeAlliance(
            accountId,
            colonyId,
            (alliance, ownedId) =>
                setMemberTitle(this.pack, alliance, ownedId, memberColonyId, titleId),
            [memberColonyId]
        );
    }

    /**
     * The leader hands the lead to another member.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `UNKNOWN_MEMBER`.
     */
    transferLeadership(
        accountId: string,
        colonyId: string,
        memberColonyId: string
    ): Promise<AllianceView> {
        return this.changeAlliance(
            accountId,
            colonyId,
            (alliance, ownedId) => transferLeadership(alliance, ownedId, memberColonyId),
            [memberColonyId]
        );
    }

    /**
     * The leader sets the alliance's description.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `DESCRIPTION_TOO_LONG`.
     */
    setDescription(
        accountId: string,
        colonyId: string,
        description: string
    ): Promise<AllianceView> {
        return this.changeAlliance(accountId, colonyId, (alliance, ownedId) =>
            setDescription(alliance, ownedId, description)
        );
    }

    /**
     * The leader, or a rank with `editIdentity`, renames the alliance or changes its tag. Unchanged
     * values are a no-op. A change starts the pack's cooldown and the colony pays its cost, once
     * for both fields; a tag change also scores `alliance.tagChanged` for the colony and files a
     * report to every member. Locks the alliance, then the colony and, for a tag change, every
     * member, in ascending id order.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED`, `IDENTITY_COOLDOWN`, `INVALID_NAME`,
     * `NAME_NOT_ALLOWED`, `INVALID_TAG`, `TAG_NOT_ALLOWED`, `NAME_TAKEN`, `TAG_TAKEN`,
     * `INSUFFICIENT_RESOURCES` and `INSUFFICIENT_ITEMS`.
     */
    changeIdentity(
        accountId: string,
        colonyId: string,
        changes: AllianceIdentityChanges
    ): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const { alliances, colonies } = repositories;
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            const retagged = changes.tag !== undefined && changes.tag !== alliance.tag;
            const memberIds = alliance.members.map((member) => member.colonyId);
            await colonies.lockByIds(retagged ? memberIds : [ownedId]);

            const now = this.clock.now();
            const changed = changeAllianceIdentity(this.pack, alliance, ownedId, changes, now);
            if (changed === alliance) {
                return this.allianceView(repositories, alliance);
            }
            await alliances.update(changed, now);

            const reportId = randomUUID();
            for (const memberId of retagged ? memberIds : [ownedId]) {
                let colony = await settleColony(
                    this.pack,
                    repositories,
                    (await colonies.findById(memberId))!,
                    now
                );
                if (memberId === ownedId) {
                    colony = chargeIdentityChange(this.pack, colony, alliance, changed, now);
                }
                if (retagged) {
                    colony = fileTagChangedReport(colony, {
                        reportId,
                        alliance: changed,
                        oldTag: alliance.tag,
                        byColonyId: ownedId,
                        at: now,
                    });
                }
                await colonies.update(colony);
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
    disbandAlliance(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.removeMembers(
            accountId,
            colonyId,
            (alliance) => {
                requireLeader(alliance, colonyId);
                return null;
            },
            () => ({ alliance: null, request: null })
        );
    }

    private async removeMembers<Remaining extends Alliance | null, Result>(
        accountId: string,
        colonyId: string,
        change: (alliance: Alliance) => Remaining,
        result: (repositories: Repositories, remaining: Remaining) => Result | Promise<Result>
    ): Promise<Result> {
        const retry = Symbol();
        for (;;) {
            const outcome = await this.unitOfWork.run(async (repositories) => {
                const { colonies, reinforcements, alliances } = repositories;
                const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
                const alliance = await this.getLockedAllianceOf(repositories, ownedId);
                const remaining = change(alliance);
                const kept = new Set(remaining?.members.map((member) => member.colonyId));
                const departed = alliance.members
                    .map((member) => member.colonyId)
                    .filter((id) => !kept.has(id));
                const replayIds = await membershipRallyColonyIds(
                    repositories.rallies,
                    alliance.id,
                    departed,
                    this.clock.now()
                );
                const planned = await reinforcements.activeInvolving(departed);
                await colonies.lockByIds([
                    ownedId,
                    ...departed,
                    ...replayIds,
                    ...(remaining && remaining.leaderColonyId !== alliance.leaderColonyId
                        ? [remaining.leaderColonyId]
                        : []),
                    ...planned.flatMap(({ senderColonyId, hostColonyId }) => [
                        senderColonyId,
                        hostColonyId,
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

    /** Applies `change` to the colony's locked alliance and saves it. */
    private changeAlliance(
        accountId: string,
        colonyId: string,
        change: (alliance: Alliance, ownedId: string) => Alliance,
        lockAlso: ReadonlyArray<string> = []
    ): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            await repositories.colonies.lockByIds([ownedId, ...lockAlso]);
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
        const rows = await repositories.colonies.profilesByIds(
            alliance.members.map(({ colonyId }) => colonyId)
        );
        return toAllianceView(
            alliance,
            new Map(
                rows.map((colony) => [colony.id, toProfileView(this.pack, colony, alliance.tag)])
            )
        );
    }

    private async requireCooldownOver(repositories: Repositories, colonyId: string, now: Date) {
        const history = await repositories.alliances.memberships([colonyId]);
        requireCooldownOver(this.pack, history, colonyId, now);
    }

    private async requestViews(
        repositories: Repositories,
        allianceId: string
    ): Promise<Array<JoinRequestView>> {
        return (await repositories.alliances.requestsTo(allianceId)).map(toJoinRequestView);
    }

    private async ownedColonyId(
        repositories: Repositories,
        accountId: string,
        colonyId: string
    ): Promise<string> {
        return requireOwnedColony(await repositories.colonies.findIdentity(colonyId), accountId).id;
    }

    /** The colony's alliance, locked. Throws `NOT_IN_ALLIANCE` if it has none. */
    private async getLockedAllianceOf(
        repositories: Repositories,
        colonyId: string
    ): Promise<Alliance> {
        const allianceId = await repositories.alliances.allianceOf(colonyId);
        const alliance = allianceId
            ? await repositories.alliances.findByIdForUpdate(allianceId)
            : null;

        if (!alliance?.members.some((member) => member.colonyId === colonyId)) {
            throw AllianceErrors.NOT_IN_ALLIANCE();
        }

        return alliance;
    }
}
