import { randomUUID } from "node:crypto";

import {
    BaseBlockTaken,
    chooseRole,
    CommonErrors,
    foundBase,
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

import type { PlayerActions } from "../action/player-actions.js";
import { withAvailableProfileName } from "../profile/profile-name-retry.js";
import type { BaseCommandRunner } from "./base-commands.js";
import { toBaseView, type BaseView } from "./base-view.js";
import { readBase } from "./read-base.js";

const MAX_FOUNDING_BLOCK_ATTEMPTS = 10;

/**
 * Responsible for a player's base: founding it, reading it, and the commands that change it at
 * home (builds, training, healing, research, items, role and formations).
 *
 * Every command throws `NOT_FOUND` for a base the account doesn't own, and what its core rule
 * throws.
 */
export class BaseService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions,
        private readonly commands: BaseCommandRunner
    ) {}

    /**
     * Founds the account's base on a free tile.
     *
     * Retries a lost block in a fresh transaction, without changing the profile name candidate.
     * A repeat gets the base that the first request founded, as it is now.
     * Throws `CONFLICT` after ten lost blocks, `MAP_FULL` when no block is free,
     * `BASE_LIMIT_REACHED` when the account already has a base, or `NOT_FOUND` for a missing account.
     */
    foundBase(accountId: string): Promise<BaseView> {
        const id = randomUUID();
        let lostBlocks = 0;
        return withAvailableProfileName(async (nameAttempt) => {
            for (;;) {
                try {
                    return await this.foundBaseOnce(accountId, id, nameAttempt);
                } catch (error) {
                    if (!(error instanceof BaseBlockTaken)) {
                        throw error;
                    }
                    lostBlocks += 1;
                    if (lostBlocks >= MAX_FOUNDING_BLOCK_ATTEMPTS) {
                        throw CommonErrors.CONFLICT("another base took this tile; try again");
                    }
                }
            }
        });
    }

    private foundBaseOnce(accountId: string, id: string, nameAttempt: number): Promise<BaseView> {
        return this.actions.run(
            async (repositories) => {
                const account = await repositories.accounts.findById(accountId);
                if (!account) {
                    throw CommonErrors.NOT_FOUND("account not found");
                }
                const name = profileNameCandidate(
                    foundingProfileName(this.pack, id, account.name),
                    nameAttempt
                );
                const base = foundBase(
                    this.pack,
                    { id, accountId, name },
                    this.clock.now(),
                    await repositories.bases.positions()
                );

                await repositories.bases.insert(base);

                return { answer: toBaseView(this.pack, base), saved: { baseId: id } };
            },
            (repositories, { baseId }) =>
                readBase(this.pack, this.clock, repositories, { accountId, baseId })
        );
    }

    /** Read-only: state is derived on read and not written back. */
    getBase(accountId: string, baseId: string): Promise<BaseView> {
        return this.unitOfWork.run((repositories) =>
            readBase(this.pack, this.clock, repositories, { accountId, baseId })
        );
    }

    startUpgrade(accountId: string, baseId: string, buildingId: string): Promise<BaseView> {
        const id = randomUUID();
        return this.commands.run(accountId, baseId, (base, now) =>
            startUpgrade(this.pack, base, { id, buildingId }, now)
        );
    }

    startTraining(
        accountId: string,
        baseId: string,
        unitId: string,
        count: number
    ): Promise<BaseView> {
        const id = randomUUID();
        return this.commands.run(accountId, baseId, (base, now) =>
            startTraining(this.pack, base, { id, unitId, count }, now)
        );
    }

    startHeal(accountId: string, baseId: string, unitId: string, count: number): Promise<BaseView> {
        const id = randomUUID();
        return this.commands.run(accountId, baseId, (base, now) =>
            startHeal(this.pack, base, { id, unitId, count }, now)
        );
    }

    startResearch(accountId: string, baseId: string, researchId: string): Promise<BaseView> {
        const id = randomUUID();
        return this.commands.run(accountId, baseId, (base, now) =>
            startResearch(this.pack, base, { id, researchId }, now)
        );
    }

    useItem(
        accountId: string,
        baseId: string,
        itemId: string,
        options: UseItemOptions
    ): Promise<BaseView> {
        return this.commands.run(accountId, baseId, (base, now) =>
            useItem(this.pack, base, itemId, now, options)
        );
    }

    chooseRole(accountId: string, baseId: string, roleId: string): Promise<BaseView> {
        return this.commands.run(accountId, baseId, (base, now) =>
            chooseRole(this.pack, base, roleId, now)
        );
    }

    setFormation(
        accountId: string,
        baseId: string,
        slot: number,
        formation: Formation
    ): Promise<BaseView> {
        return this.commands.run(accountId, baseId, (base, now) =>
            setFormation(this.pack, base, slot, formation, now)
        );
    }
}
