import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    changeAllianceIdentity,
    changeJoinSettings,
    chargeIdentityChange,
    createAlliance,
    kickMember,
    leaveAlliance,
    requestDroppedReport,
    requireCooldownOver,
    requireLeader,
    requireOpen,
    requireRequestsTaken,
    requireRequestTo,
    requireSameWorld,
    setDescription,
    setMemberRank,
    setMemberTitle,
    tagChangedReport,
    transferLeadership,
    type Alliance,
    type AllianceIdentityChanges,
    type Clock,
    type ContentPack,
    type JoinSettingsChanges,
    type Repositories,
    type UnitOfWork,
    type Base,
} from "@4x-engine/core";

import type { ActionRepositories, PlayerActions } from "../action/player-actions.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { toProfileView } from "../profile/profile-view.js";
import { admissionLockIds, admitBase, requireNoAlliance } from "./alliance-admissions.js";
import { completeDeparture, planDeparture } from "./alliance-departures.js";
import {
    toAllianceView,
    toJoinRequestView,
    type AllianceView,
    type JoinRequestsView,
    type JoinRequestView,
    type MembershipView,
} from "./alliance-view.js";

/**
 * Responsible for alliances: founding, open joins, requests to join, leaving and kicking.
 * Membership changes are dated `now`, so replays of earlier arrivals keep the alliances they saw.
 *
 * Every operation on a base throws `NOT_FOUND` for a base the account doesn't own.
 */
export class AllianceService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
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
     * Founds an alliance led by the base, in the base's home world.
     *
     * Throws `ALREADY_IN_ALLIANCE` if it is in one, `ALLIANCE_COOLDOWN` while it waits out a past
     * stint, `INVALID_NAME` or `NAME_NOT_ALLOWED` for a blank or banned name, `INVALID_TAG` or
     * `TAG_NOT_ALLOWED` for a missing, malformed or banned tag (or any tag without pack tags), and
     * `NAME_TAKEN` or `TAG_TAKEN` when an alliance of its world has the name or tag, ignoring case.
     */
    createAlliance(
        accountId: string,
        baseId: string,
        identity: { name: string; tag?: string }
    ): Promise<AllianceView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const owned = await this.ownedBase(repositories, accountId, baseId);
            const ownedId = owned.id;
            await repositories.bases.lockByIds([ownedId]);
            await requireNoAlliance(repositories.alliances, ownedId);
            const now = this.clock.now();
            await this.requireCooldownOver(repositories, ownedId, now);

            const alliance = createAlliance(
                this.pack,
                { id: randomUUID(), ...identity, worldId: owned.homeWorldId },
                ownedId,
                now
            );
            await repositories.alliances.insert(alliance);

            return this.allianceView(repositories, alliance);
        });
    }

    /**
     * Joins an alliance that is `open`, at once.
     *
     * Throws `UNKNOWN_ALLIANCE`, `ALREADY_IN_ALLIANCE` for a base in one, `ALLIANCE_CLOSED` or
     * `ALLIANCE_NOT_OPEN` for an alliance that isn't open, `WRONG_WORLD` for one of another world,
     * `ALLIANCE_COOLDOWN` while the base waits out a past stint, `ALLIANCE_FULL` and `RANK_FULL`.
     */
    joinOpenAlliance(accountId: string, baseId: string, allianceId: string): Promise<AllianceView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { alliances, bases, rallies } = repositories;
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await alliances.findByIdForUpdate(allianceId);
            if (!alliance) {
                throw AllianceErrors.UNKNOWN_ALLIANCE();
            }
            await bases.lockByIds(
                await admissionLockIds(rallies, alliance, ownedId, this.clock.now())
            );
            await requireNoAlliance(alliances, ownedId);
            requireOpen(alliance);

            const joined = await admitBase(
                this.pack,
                repositories,
                { alliance, baseId: ownedId, joinedBy: "open" },
                this.clock.now()
            );

            return this.allianceView(repositories, joined);
        });
    }

    /**
     * Asks to join an alliance, replacing the base's earlier request if it has one.
     *
     * Throws `UNKNOWN_ALLIANCE`, `ALREADY_IN_ALLIANCE` for a base in one, `WRONG_WORLD` for an
     * alliance of another world, `ALLIANCE_CLOSED` for one that takes no requests, and
     * `ALLIANCE_COOLDOWN` while the base waits out a past stint.
     */
    requestToJoin(accountId: string, baseId: string, allianceId: string): Promise<JoinRequestView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const owned = await this.ownedBase(repositories, accountId, baseId);
            const ownedId = owned.id;
            const alliance = (await repositories.alliances.lockById(allianceId))
                ? await repositories.alliances.findById(allianceId)
                : null;
            if (!alliance) {
                throw AllianceErrors.UNKNOWN_ALLIANCE();
            }
            await repositories.bases.lockByIds([ownedId]);
            await requireNoAlliance(repositories.alliances, ownedId);
            requireSameWorld(alliance, owned.homeWorldId);
            requireRequestsTaken(alliance);
            const now = this.clock.now();
            await this.requireCooldownOver(repositories, ownedId, now);

            const request = { baseId: ownedId, allianceId, requestedAt: now };
            await repositories.alliances.saveRequest(request);

            return toJoinRequestView(request);
        });
    }

    /** Withdraws the base's request. Throws `UNKNOWN_REQUEST` if it has none. */
    cancelRequest(accountId: string, baseId: string): Promise<MembershipView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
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
     * can't pass the size cap together. A refusal keeps the request.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED`, `UNKNOWN_REQUEST`, `ALLIANCE_FULL` and
     * `RANK_FULL`.
     */
    approveRequest(
        accountId: string,
        baseId: string,
        requesterBaseId: string
    ): Promise<AllianceView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            const lockIds = await admissionLockIds(
                repositories.rallies,
                alliance,
                requesterBaseId,
                this.clock.now()
            );
            await repositories.bases.lockByIds([ownedId, ...lockIds]);
            const request = await repositories.alliances.findRequest(requesterBaseId);
            requireRequestTo(this.pack, alliance, ownedId, request);

            const joined = await admitBase(
                this.pack,
                repositories,
                { alliance, baseId: requesterBaseId, joinedBy: "request" },
                this.clock.now()
            );

            return this.allianceView(repositories, joined);
        });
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
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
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
    leaveAlliance(accountId: string, baseId: string): Promise<MembershipView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            await this.removeMembers(repositories, accountId, baseId, (alliance) =>
                leaveAlliance(this.pack, alliance, baseId)
            );

            return { alliance: null, request: null };
        });
    }

    /**
     * A member with `kick` removes a lower-ranked member from the base's alliance.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_PERMITTED` and `UNKNOWN_MEMBER`.
     */
    kickMember(accountId: string, baseId: string, memberBaseId: string): Promise<AllianceView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const remaining = await this.removeMembers(
                repositories,
                accountId,
                baseId,
                (alliance) => kickMember(this.pack, alliance, baseId, memberBaseId)
            );

            return this.allianceView(repositories, remaining);
        });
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
     * The leader, or a rank with `editJoinSettings`, changes who may join. Unchanged values are a
     * no-op. Closing the alliance drops the requests to join it, with a report to each base that
     * had asked; those bases are neither locked, settled nor saved. Opening it admits nobody: the
     * requests stay.
     *
     * Throws `NOT_IN_ALLIANCE` and `NOT_PERMITTED`.
     */
    changeJoinSettings(
        accountId: string,
        baseId: string,
        changes: JoinSettingsChanges
    ): Promise<AllianceView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { alliances, bases, reports } = repositories;
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            await bases.lockByIds([ownedId]);

            const changed = changeJoinSettings(this.pack, alliance, ownedId, changes);
            if (changed === alliance) {
                return this.allianceView(repositories, alliance);
            }
            const now = this.clock.now();
            await alliances.update(changed, now);

            if (changed.joinPolicy === "closed") {
                const report = requestDroppedReport({
                    reportId: randomUUID(),
                    allianceId: alliance.id,
                    at: now,
                });
                const droppedIds = await alliances.deleteRequestsTo(alliance.id);
                await reports.add(droppedIds.map((id) => ({ baseId: id, report })));
            }

            return this.allianceView(repositories, changed);
        });
    }

    /**
     * The leader, or a rank with `editIdentity`, renames the alliance or changes its tag. Unchanged
     * values are a no-op. A change starts the pack's cooldown and the base pays its cost, once
     * for both fields; a tag change also scores `alliance.tagChanged` for the base and files a
     * report to every member. Locks the alliance, then the base; the other members' bases are
     * neither locked, settled nor saved.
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
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { alliances, bases, reports } = repositories;
            const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            await bases.lockByIds([ownedId]);

            const now = this.clock.now();
            const changed = changeAllianceIdentity(this.pack, alliance, ownedId, changes, now);
            if (changed === alliance) {
                return this.allianceView(repositories, alliance);
            }
            await alliances.update(changed, now);

            const base = await settleBase(
                this.pack,
                repositories,
                (await bases.findById(ownedId))!,
                now
            );
            await bases.update(chargeIdentityChange(this.pack, base, alliance, changed, now));

            if (changed.tag !== alliance.tag) {
                const report = tagChangedReport({
                    reportId: randomUUID(),
                    alliance: changed,
                    oldTag: alliance.tag,
                    byBaseId: ownedId,
                    at: now,
                });
                await reports.add(
                    alliance.members.map(({ baseId: id }) => ({ baseId: id, report }))
                );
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
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            await this.removeMembers(repositories, accountId, baseId, (alliance) => {
                requireLeader(alliance, baseId);
                return null;
            });

            return { alliance: null, request: null };
        });
    }

    /**
     * Saves the alliance that `change` leaves, or removes it for null and publishes
     * `alliance.disbanded`, and sends the departed members' reinforcements home.
     */
    private async removeMembers<Remaining extends Alliance | null>(
        repositories: ActionRepositories,
        accountId: string,
        baseId: string,
        change: (alliance: Alliance) => Remaining
    ): Promise<Remaining> {
        const ownedId = await this.ownedBaseId(repositories, accountId, baseId);
        const alliance = await this.getLockedAllianceOf(repositories, ownedId);
        const remaining = change(alliance);
        const departure = await planDeparture(repositories, alliance, remaining, this.clock.now());
        await repositories.bases.lockByIds([ownedId, ...departure.lockIds]);

        await completeDeparture(repositories, departure, this.clock.now());
        return remaining;
    }

    /** Applies `change` to the base's locked alliance and saves it. */
    private changeAlliance(
        accountId: string,
        baseId: string,
        change: (alliance: Alliance, ownedId: string) => Alliance,
        lockAlso: ReadonlyArray<string> = []
    ): Promise<AllianceView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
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
        return (await this.ownedBase(repositories, accountId, baseId)).id;
    }

    private async ownedBase(
        repositories: Repositories,
        accountId: string,
        baseId: string
    ): Promise<Pick<Base, "id" | "homeWorldId">> {
        return requireOwnedBase(await repositories.bases.findIdentity(baseId), accountId);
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
