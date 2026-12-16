import {
    purchaseOffer,
    storeOf,
    type Clock,
    type ContentPack,
    type UnitOfWork,
} from "@4x-engine/core";

import type { BaseCommandRunner } from "../base/base-commands.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import type { BaseView } from "../base/base-view.js";
import { toStoreView, type StoreView } from "./store-view.js";

/**
 * Responsible for a base's store: the pack's offers as the base sees them, and buying them.
 *
 * Both throw `NOT_FOUND` for a base the account doesn't own.
 */
export class StoreService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: BaseCommandRunner
    ) {}

    /** Every offer, with the base's purchases and whether it can buy it now. */
    getStore(accountId: string, baseId: string): Promise<StoreView> {
        return this.unitOfWork.run(async (repositories) => {
            const base = requireOwnedBase(await repositories.bases.findById(baseId), accountId);

            const now = this.clock.now();
            const settled = this.pack.store.some(({ requires }) => requires !== undefined)
                ? await settleBase(this.pack, repositories, base, now)
                : base;
            return toStoreView(storeOf(this.pack, settled, now));
        });
    }

    /** Buys one of the offer; throws what core's purchaseOffer throws. */
    purchase(accountId: string, baseId: string, offerId: string): Promise<BaseView> {
        return this.commands.run(accountId, baseId, (base, now) =>
            purchaseOffer(this.pack, base, offerId, now)
        );
    }
}
