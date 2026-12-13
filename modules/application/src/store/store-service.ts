import {
    purchaseOffer,
    storeOf,
    type Clock,
    type ContentPack,
    type UnitOfWork,
} from "@4x-engine/core";

import type { ColonyCommandRunner } from "../colony/colony-commands.js";
import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import type { ColonyView } from "../colony/colony-view.js";
import { toStoreView, type StoreView } from "./store-view.js";

/**
 * Responsible for a colony's store: the pack's offers as the colony sees them, and buying them.
 *
 * Both throw `NOT_FOUND` for a colony the account doesn't own.
 */
export class StoreService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: ColonyCommandRunner
    ) {}

    /** Every offer, with the colony's purchases and whether it can buy it now. */
    getStore(accountId: string, colonyId: string): Promise<StoreView> {
        return this.unitOfWork.run(async (repositories) => {
            const colony = requireOwnedColony(
                await repositories.colonies.findById(colonyId),
                accountId
            );

            const now = this.clock.now();
            const settled = this.pack.store.some(({ requires }) => requires !== undefined)
                ? await settleColony(this.pack, repositories, colony, now)
                : colony;
            return toStoreView(storeOf(this.pack, settled, now));
        });
    }

    /** Buys one of the offer; throws what core's purchaseOffer throws. */
    purchase(accountId: string, colonyId: string, offerId: string): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, (colony, now) =>
            purchaseOffer(this.pack, colony, offerId, now)
        );
    }
}
