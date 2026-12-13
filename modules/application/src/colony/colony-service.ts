import { randomUUID } from "node:crypto";

import {
    chooseRole,
    CommonErrors,
    foundColony,
    foundingProfileName,
    profileNameCandidate,
    setFormation,
    startHeal,
    startResearch,
    startTraining,
    startUpgrade,
    useItem,
    type Clock,
    type ContentPack,
    type Formation,
    type UnitOfWork,
    type UseItemOptions,
} from "@4x-engine/core";

import { withAvailableProfileName } from "../profile/profile-name-retry.js";
import type { ColonyCommandRunner } from "./colony-commands.js";
import { requireOwnedColony, settleColony } from "./colony-settlement.js";
import { toColonyView, type ColonyView } from "./colony-view.js";

/**
 * Responsible for a player's colony: founding it, reading it, and the commands that change it at
 * home (builds, training, healing, research, items, role and formations).
 *
 * Every command throws `NOT_FOUND` for a colony the account doesn't own, and what its core rule
 * throws.
 */
export class ColonyService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: ColonyCommandRunner
    ) {}

    /**
     * Founds the account's colony on a free tile.
     *
     * Throws `COLONY_LIMIT_REACHED` when the account already has one, and `CONFLICT` when
     * another colony took the tile at the same moment, or `NOT_FOUND` for a missing account.
     */
    foundColony(accountId: string): Promise<ColonyView> {
        const id = randomUUID();
        return withAvailableProfileName((attempt) =>
            this.unitOfWork.run(async (repositories) => {
                const account = await repositories.accounts.findById(accountId);
                if (!account) {
                    throw CommonErrors.NOT_FOUND("account not found");
                }
                const name = profileNameCandidate(
                    foundingProfileName(this.pack, id, account.name),
                    attempt
                );
                const colony = foundColony(
                    this.pack,
                    { id, accountId, name },
                    this.clock.now(),
                    await repositories.colonies.positions()
                );

                await repositories.colonies.insert(colony);

                return toColonyView(this.pack, colony);
            })
        );
    }

    /** Read-only: state is derived on read and not written back. */
    getColony(accountId: string, colonyId: string): Promise<ColonyView> {
        return this.unitOfWork.run(async (repositories) => {
            const colony = requireOwnedColony(
                await repositories.colonies.findById(colonyId),
                accountId
            );
            const settled = await settleColony(this.pack, repositories, colony, this.clock.now());

            return toColonyView(this.pack, settled);
        });
    }

    startUpgrade(accountId: string, colonyId: string, buildingId: string): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, (colony, now) =>
            startUpgrade(this.pack, colony, buildingId, now)
        );
    }

    startTraining(
        accountId: string,
        colonyId: string,
        unitId: string,
        count: number
    ): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, (colony, now) =>
            startTraining(this.pack, colony, unitId, count, now)
        );
    }

    startHeal(
        accountId: string,
        colonyId: string,
        unitId: string,
        count: number
    ): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, (colony, now) =>
            startHeal(this.pack, colony, unitId, count, now)
        );
    }

    startResearch(accountId: string, colonyId: string, researchId: string): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, (colony, now) =>
            startResearch(this.pack, colony, researchId, now)
        );
    }

    useItem(
        accountId: string,
        colonyId: string,
        itemId: string,
        options: UseItemOptions
    ): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, (colony, now) =>
            useItem(this.pack, colony, itemId, now, options)
        );
    }

    chooseRole(accountId: string, colonyId: string, roleId: string): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, (colony, now) =>
            chooseRole(this.pack, colony, roleId, now)
        );
    }

    setFormation(
        accountId: string,
        colonyId: string,
        slot: number,
        formation: Formation
    ): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, (colony, now) =>
            setFormation(this.pack, colony, slot, formation, now)
        );
    }
}
