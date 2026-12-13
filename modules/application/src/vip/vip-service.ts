import type { Clock, ContentPack, UnitOfWork } from "@4x-engine/core";

import { requireOwnedColony } from "../colony/colony-settlement.js";
import { toVipView, type VipView } from "./vip-view.js";

export class VipService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /** Throws `NOT_FOUND` for a missing colony or a colony the account doesn't own. */
    getVip(accountId: string, colonyId: string): Promise<VipView> {
        return this.unitOfWork.run(async ({ colonies }) => {
            const colony = requireOwnedColony(await colonies.findById(colonyId), accountId);
            return toVipView(this.pack, colony, this.clock.now());
        });
    }
}
