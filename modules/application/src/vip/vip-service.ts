import { claimVipDaily, type Clock, type ContentPack, type UnitOfWork } from "@4x-engine/core";

import type { BaseCommandRunner } from "../base/base-commands.js";
import { requireOwnedBase } from "../base/base-settlement.js";
import type { BaseView } from "../base/base-view.js";
import { toVipView, type VipView } from "./vip-view.js";

export class VipService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: BaseCommandRunner
    ) {}

    /** Throws `NOT_FOUND` for a missing base or a base the account doesn't own. */
    getVip(accountId: string, baseId: string): Promise<VipView> {
        return this.unitOfWork.run(async ({ bases }) => {
            const base = requireOwnedBase(await bases.findById(baseId), accountId);
            return toVipView(this.pack, base, this.clock.now());
        });
    }

    /** Throws `NOT_FOUND` for an unowned base and the errors from claimVipDaily. */
    claimDaily(accountId: string, baseId: string): Promise<BaseView> {
        return this.commands.run(accountId, baseId, (settled, now) =>
            claimVipDaily(this.pack, settled, now)
        );
    }
}
