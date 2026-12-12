import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    approveRequest,
    createAlliance,
    kickMember,
    leaveAlliance,
    requireCooldownOver,
    requireLeader,
    requireRequestTo,
    setDescription,
    setMemberRank,
    setMemberTitle,
    transferLeadership,
    type Alliance,
    type Clock,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import { requireOwnedColony } from "../colony/colony-settlement.js";
import { recallReinforcementsOf } from "../reinforcement/reinforcement-service.js";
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

            return toAllianceView(alliance);
        });
    }

    getMembership(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const allianceId = await repositories.alliances.allianceOf(ownedId);
            const alliance = allianceId ? await repositories.alliances.findById(allianceId) : null;
            const request = await repositories.alliances.findRequest(ownedId);

            return {
                alliance: alliance && toAllianceView(alliance),
                request: request && toJoinRequestView(request),
            };
        });
    }

    /**
     * Founds an alliance led by the colony.
     *
     * Throws `ALREADY_IN_ALLIANCE` if it is in one, and `ALLIANCE_COOLDOWN` while it waits out a
     * past stint.
     */
    createAlliance(accountId: string, colonyId: string, name: string): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            if (await repositories.alliances.allianceOf(ownedId)) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            await this.requireCooldownOver(repositories, ownedId);

            const alliance = createAlliance({ id: randomUUID(), name }, ownedId, this.clock.now());
            await repositories.alliances.insert(alliance);

            return toAllianceView(alliance);
        });
    }

    /**
     * Asks to join an alliance, replacing the colony's earlier request if it has one. Approval
     * needs no cooldown check: the colony can't leave an alliance while its request waits, since
     * joining or founding one drops the request.
     *
     * Throws `UNKNOWN_ALLIANCE`, `ALREADY_IN_ALLIANCE` for a colony in one, and
     * `ALLIANCE_COOLDOWN` while it waits out a past stint.
     */
    requestToJoin(
        accountId: string,
        colonyId: string,
        allianceId: string
    ): Promise<JoinRequestView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            if (!(await repositories.alliances.findById(allianceId))) {
                throw AllianceErrors.UNKNOWN_ALLIANCE();
            }
            if (await repositories.alliances.allianceOf(ownedId)) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            await this.requireCooldownOver(repositories, ownedId);

            const request = { colonyId: ownedId, allianceId, requestedAt: this.clock.now() };
            await repositories.alliances.saveRequest(request);

            return toJoinRequestView(request);
        });
    }

    /** Withdraws the colony's request. Throws `UNKNOWN_REQUEST` if it has none. */
    cancelRequest(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            if (!(await repositories.alliances.deleteRequest(ownedId))) {
                throw AllianceErrors.UNKNOWN_REQUEST();
            }

            const allianceId = await repositories.alliances.allianceOf(ownedId);
            const alliance = allianceId ? await repositories.alliances.findById(allianceId) : null;

            return { alliance: alliance && toAllianceView(alliance), request: null };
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
     * can't pass the size cap together. A full alliance keeps the request.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED`, `UNKNOWN_REQUEST` and `ALLIANCE_FULL`.
     */
    approveRequest(
        accountId: string,
        colonyId: string,
        requesterColonyId: string
    ): Promise<AllianceView> {
        return this.unitOfWork.runAlone(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            const request = await repositories.alliances.findRequest(requesterColonyId);

            const now = this.clock.now();
            const joined = approveRequest(this.pack, alliance, ownedId, request, now);
            await repositories.alliances.update(joined, now);

            return toAllianceView(joined);
        });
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
    leaveAlliance(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.unitOfWork.runAlone(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            const remaining = leaveAlliance(this.pack, alliance, ownedId);
            const now = this.clock.now();
            await recallReinforcementsOf(repositories, [ownedId], now);

            if (remaining) {
                await repositories.alliances.update(remaining, now);
            } else {
                await repositories.alliances.remove(alliance.id, now);
            }

            return { alliance: null, request: null };
        });
    }

    /**
     * A member with `kick` removes a lower-ranked member from the colony's alliance.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `UNKNOWN_MEMBER`.
     */
    kickMember(accountId: string, colonyId: string, memberColonyId: string): Promise<AllianceView> {
        return this.changeAlliance(
            accountId,
            colonyId,
            (alliance, ownedId) => kickMember(this.pack, alliance, ownedId, memberColonyId),
            "membership"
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
        return this.changeAlliance(accountId, colonyId, (alliance, ownedId) =>
            setMemberRank(this.pack, alliance, ownedId, memberColonyId, rankId)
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
        return this.changeAlliance(accountId, colonyId, (alliance, ownedId) =>
            setMemberTitle(this.pack, alliance, ownedId, memberColonyId, titleId)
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
        return this.changeAlliance(accountId, colonyId, (alliance, ownedId) =>
            transferLeadership(alliance, ownedId, memberColonyId)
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
     * The leader disbands the alliance at once: every stint ends now, so every member waits out
     * the cooldown, and every request to it goes.
     *
     * Throws `NOT_IN_ALLIANCE` and `NOT_PERMITTED`.
     */
    disbandAlliance(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.unitOfWork.runAlone(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            requireLeader(alliance, ownedId);
            const now = this.clock.now();

            const memberIds = alliance.members.map((member) => member.colonyId);
            await recallReinforcementsOf(repositories, memberIds, now);
            await repositories.alliances.remove(alliance.id, now);

            return { alliance: null, request: null };
        });
    }

    /** Applies `change` to the colony's locked alliance and saves it. */
    private changeAlliance(
        accountId: string,
        colonyId: string,
        change: (alliance: Alliance, ownedId: string) => Alliance,
        changes: "details" | "membership" = "details"
    ): Promise<AllianceView> {
        const work = async (repositories: Repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            const changed = change(alliance, ownedId);
            const now = this.clock.now();

            const departed = alliance.members
                .map((member) => member.colonyId)
                .filter((id) => !changed.members.some((member) => member.colonyId === id));
            await recallReinforcementsOf(repositories, departed, now);
            await repositories.alliances.update(changed, now);

            return toAllianceView(changed);
        };

        return changes === "membership"
            ? this.unitOfWork.runAlone(work)
            : this.unitOfWork.run(work);
    }

    private async requireCooldownOver(repositories: Repositories, colonyId: string) {
        const history = await repositories.alliances.memberships([colonyId]);
        requireCooldownOver(this.pack, history, colonyId, this.clock.now());
    }

    private async requestViews(
        repositories: Repositories,
        allianceId: string
    ): Promise<JoinRequestView[]> {
        return (await repositories.alliances.requestsTo(allianceId)).map(toJoinRequestView);
    }

    private async ownedColonyId(
        repositories: Repositories,
        accountId: string,
        colonyId: string
    ): Promise<string> {
        return requireOwnedColony(await repositories.colonies.findById(colonyId), accountId).id;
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

        if (!alliance) {
            throw AllianceErrors.NOT_IN_ALLIANCE();
        }

        return alliance;
    }
}
