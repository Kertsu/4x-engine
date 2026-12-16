import { randomUUID } from "node:crypto";

import {
    BaseBlockTaken,
    chooseRole,
    CommonErrors,
    foundBase,
    foundingProfileName,
    setFormation,
    startHeal,
    startResearch,
    startTraining,
    startUpgrade,
    useItem,
    type Clock,
    type ContentPack,
    type Formation,
    type RandomSource,
    type UnitOfWork,
    type UseItemOptions,
} from "@4x-engine/core";

import type { PlayerActions } from "../action/player-actions.js";
import { withAvailableProfileName, type PickProfileName } from "../profile/profile-name-retry.js";
import type { BaseCommandRunner } from "./base-commands.js";
import { toBaseView, type BaseView, type ItemUseView } from "./base-view.js";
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
        private readonly random: RandomSource,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions,
        private readonly commands: BaseCommandRunner
    ) {}

    /**
     * Founds a base of the account in the newest world, on a free tile, named after the account's
     * label when a player rename would accept it, else the fallback name; a taken name gets the
     * next suffix.
     *
     * Retries a lost block in a fresh transaction, without changing the profile name candidate.
     * A repeat gets the base that the first request founded, as it is now.
     * Throws `CONFLICT` after ten lost blocks or when no name a rename accepts is left,
     * `MAP_FULL` when no block is free, `BASE_LIMIT_REACHED` when the account already has a
     * base in that world, or `NOT_FOUND` for a missing account.
     */
    foundBase(accountId: string): Promise<BaseView> {
        const id = randomUUID();
        let lostBlocks = 0;
        return withAvailableProfileName(this.pack.profile, id, async (pickName) => {
            for (;;) {
                try {
                    return await this.foundBaseOnce(accountId, id, pickName);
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

    private foundBaseOnce(
        accountId: string,
        id: string,
        pickName: PickProfileName
    ): Promise<BaseView> {
        return this.actions.run(
            async (repositories) => {
                const account = await repositories.accounts.findById(accountId);
                if (!account) {
                    throw CommonErrors.NOT_FOUND("account not found");
                }
                const world = await repositories.worlds.getNewest();
                const name = pickName(foundingProfileName(this.pack.profile, id, account.name));
                const base = foundBase(
                    this.pack,
                    { id, accountId, homeWorldId: world.id, name },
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

    /**
     * Uses an item. For a drop item the answer adds what its rolls gave, which is saved, so a
     * repeat shows the same and rolls nothing.
     */
    useItem(
        accountId: string,
        baseId: string,
        itemId: string,
        options: Omit<UseItemOptions, "random">
    ): Promise<ItemUseView> {
        return this.commands.runBesideView(accountId, baseId, async (settled, now) => {
            const use = { ...options, random: this.random };
            const { base, opened } = useItem(this.pack, settled, itemId, now, use);
            return { base, result: opened ? { opened } : {} };
        });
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
