import {
    creditResources,
    addItems,
    allianceRewardCutoff,
    claimAllianceRewards,
    listAllianceRewards,
    type AllianceRewardAmounts,
    type AllianceRewardCursor,
    type AllianceRewardSelection,
    type Clock,
    type ContentPack,
    type UnitOfWork,
} from "@4x-engine/core";

import type { PlayerActions } from "../action/player-actions.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { toAllianceRewardsView, type AllianceRewardsView } from "./alliance-view.js";

const REWARD_PAGE_SIZE = 50;

export class AllianceRewardService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
    ) {}

    /** Lists eligible rewards without crediting them. Throws `NOT_FOUND` for an unowned base. */
    getRewards(
        accountId: string,
        baseId: string,
        after?: AllianceRewardCursor
    ): Promise<AllianceRewardsView> {
        return this.unitOfWork.run(async (repositories) => {
            requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const now = this.clock.now();
            const stints = await repositories.alliances.roleStints(
                baseId,
                allianceRewardCutoff(this.pack, now)
            );
            const payouts = listAllianceRewards(this.pack, stints, now, {
                limit: REWARD_PAGE_SIZE + 1,
                after,
            });

            return toAllianceRewardsView(payouts, REWARD_PAGE_SIZE);
        });
    }

    /**
     * Credits one or all available payouts. Locks role stints before the base row: a seat
     * change can also lock a stint before inserting a new row referencing the base.
     * Throws `NOT_FOUND` for an unowned base or `UNKNOWN_ALLIANCE_REWARD` for an unavailable payout.
     */
    claimRewards(
        accountId: string,
        baseId: string,
        selection: AllianceRewardSelection
    ): Promise<AllianceRewardAmounts> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const cutoff = allianceRewardCutoff(this.pack, this.clock.now());
            const stints = await repositories.alliances.roleStints(baseId, cutoff, true);
            const base = requireOwnedBase(
                await repositories.bases.findByIdForUpdate(baseId),
                accountId
            );
            const now = this.clock.now();
            const reward = claimAllianceRewards(this.pack, stints, now, selection);
            if (reward.changes.length === 0) {
                return { resources: {}, items: {} };
            }

            const settled = await settleBase(this.pack, repositories, base, now);
            const credit = creditResources(this.pack, settled, reward.resources);
            const items = addItems(settled.items, reward.items);
            await repositories.bases.update({ ...credit.base, items });
            for (const { stintId, claims } of reward.changes) {
                await repositories.alliances.saveRewardClaims(stintId, claims);
            }

            return { resources: credit.added, items: reward.items };
        });
    }
}
