import { claimVipDaily, type Clock, type ContentPack, type UnitOfWork } from "@4x-engine/core";

import type { ColonyCommandRunner } from "../colony/colony-commands.js";
import { requireOwnedColony } from "../colony/colony-settlement.js";
import type { ColonyView } from "../colony/colony-view.js";
import { toVipView, type VipView } from "./vip-view.js";

export class VipService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: ColonyCommandRunner
    ) {}

    /** Throws `NOT_FOUND` for a missing colony or a colony the account doesn't own. */
    getVip(accountId: string, colonyId: string): Promise<VipView> {
        return this.unitOfWork.run(async ({ colonies }) => {
            const colony = requireOwnedColony(await colonies.findById(colonyId), accountId);
            return toVipView(this.pack, colony, this.clock.now());
        });
    }

    /** Throws `NOT_FOUND` for an unowned colony and the errors from claimVipDaily. */
    claimDaily(accountId: string, colonyId: string): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, (settled, now) =>
            claimVipDaily(this.pack, settled, now)
        );
    }
}
