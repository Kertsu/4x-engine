import {
    addCapped,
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

import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import { toAllianceRewardsView, type AllianceRewardsView } from "./alliance-view.js";

const REWARD_PAGE_SIZE = 50;

export class AllianceRewardService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /** Lists eligible rewards without crediting them. Throws `NOT_FOUND` for an unowned colony. */
    getRewards(
        accountId: string,
        colonyId: string,
        after?: AllianceRewardCursor
    ): Promise<AllianceRewardsView> {
        return this.unitOfWork.run(async (repositories) => {
            requireOwnedColony(await repositories.colonies.findById(colonyId), accountId);
            const now = this.clock.now();
            const stints = await repositories.alliances.roleStints(
                colonyId,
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
     * Credits one or all available payouts. Locks role stints before the colony row: a seat
     * change can also lock a stint before inserting a new row referencing the colony.
     * Throws `NOT_FOUND` for an unowned colony or `UNKNOWN_ALLIANCE_REWARD` for an unavailable payout.
     */
    claimRewards(
        accountId: string,
        colonyId: string,
        selection: AllianceRewardSelection
    ): Promise<AllianceRewardAmounts> {
        return this.unitOfWork.run(async (repositories) => {
            requireOwnedColony(await repositories.colonies.findById(colonyId), accountId);
            const cutoff = allianceRewardCutoff(this.pack, this.clock.now());
            const stints = await repositories.alliances.roleStints(colonyId, cutoff, true);
            const colony = requireOwnedColony(
                await repositories.colonies.findByIdForUpdate(colonyId),
                accountId
            );
            const now = this.clock.now();
            const reward = claimAllianceRewards(this.pack, stints, now, selection);
            if (reward.changes.length === 0) {
                return { resources: {}, items: {} };
            }

            const settled = await settleColony(this.pack, repositories, colony, now);
            const { resources, added } = addCapped(this.pack, settled, reward.resources);
            const items = addItems(settled.items, reward.items);
            await repositories.colonies.update({ ...settled, resources, items });
            for (const { stintId, claims } of reward.changes) {
                await repositories.alliances.saveRewardClaims(stintId, claims);
            }

            return { resources: added, items: reward.items };
        });
    }
}
