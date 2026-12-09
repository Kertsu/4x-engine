import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    createAlliance,
    joinAlliance,
    kickMember,
    leaveAlliance,
    type Alliance,
    type Clock,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import { requireOwnedColony } from "../colony/colony-settlement.js";
import { toAllianceView, type AllianceView, type MembershipView } from "./alliance-view.js";

/**
 * Responsible for alliances: founding, joining, leaving and kicking. Membership changes are dated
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

            return { alliance: alliance && toAllianceView(alliance) };
        });
    }

    /** Founds an alliance led by the colony. Throws `ALREADY_IN_ALLIANCE` if it is in one. */
    createAlliance(accountId: string, colonyId: string, name: string): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            if (await repositories.alliances.allianceOf(ownedId)) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }

            const alliance = createAlliance({ id: randomUUID(), name }, ownedId, this.clock.now());
            await repositories.alliances.insert(alliance);

            return toAllianceView(alliance);
        });
    }

    /**
     * Joins an alliance, under its lock so two joins can't pass the size cap together.
     *
     * Throws `UNKNOWN_ALLIANCE`, `ALREADY_IN_ALLIANCE` for a colony in one, and `ALLIANCE_FULL`.
     */
    joinAlliance(accountId: string, colonyId: string, allianceId: string): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await repositories.alliances.findByIdForUpdate(allianceId);
            if (!alliance) {
                throw AllianceErrors.UNKNOWN_ALLIANCE();
            }
            if (await repositories.alliances.allianceOf(ownedId)) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }

            const now = this.clock.now();
            const joined = joinAlliance(this.pack, alliance, ownedId, now);
            await repositories.alliances.update(joined, now);

            return toAllianceView(joined);
        });
    }

    /**
     * Leaves the colony's alliance; the last member out disbands it.
     *
     * Throws `NOT_IN_ALLIANCE` for a colony in none.
     */
    leaveAlliance(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            const remaining = leaveAlliance(alliance, ownedId);
            const now = this.clock.now();

            if (remaining) {
                await repositories.alliances.update(remaining, now);
            } else {
                await repositories.alliances.remove(alliance.id, now);
            }

            return { alliance: null };
        });
    }

    /**
     * The leader removes a member from the colony's alliance.
     *
     * Throws `NOT_IN_ALLIANCE`, `NOT_LEADER` and `UNKNOWN_MEMBER`.
     */
    kickMember(accountId: string, colonyId: string, memberColonyId: string): Promise<AllianceView> {
        return this.unitOfWork.run(async (repositories) => {
            const ownedId = await this.ownedColonyId(repositories, accountId, colonyId);
            const alliance = await this.getLockedAllianceOf(repositories, ownedId);
            const remaining = kickMember(alliance, ownedId, memberColonyId);

            await repositories.alliances.update(remaining, this.clock.now());

            return toAllianceView(remaining);
        });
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
